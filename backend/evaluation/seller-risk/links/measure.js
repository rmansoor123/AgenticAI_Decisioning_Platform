// backend/evaluation/seller-risk/links/measure.js — what the rules for links find among simulated sellers (plan S2 Task 5). Offline and
// free: a list in memory instead of the database, a key made here. The report on the development seeds 5301-5306 is written once per
// version, on a clean commit; a trial takes seeds under 100 and writes nothing. All other seeds are refused.
import { existsSync, mkdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cleanState, createGit, fault, sha256Of, writeOnce } from '../../kya/verification-eval.js';
import { duplicateFinder } from '../../../services/seller-risk/assess.js';
import { fingerprintsOf } from '../../../services/seller-risk/links/fingerprint.js';
import { groupOf } from '../../../services/seller-risk/links/groups.js';
import { unreadableKinds } from '../../../services/seller-risk/links/kinds.js';
import { blockedLinkOf, groupPartialOf, linksOf } from '../../../services/seller-risk/links/rules.js';
import { LINK_DEVELOPMENT_SEEDS, LINK_SHARES, SHARED_DETAILS, planLinks } from '../../../services/seller-risk/simulator/links-plan.js';
import { createMemoryStore } from './memory-store.js';
import { TARGETS, scoreOf } from './score.js';

export const LINKS_VERSION = 'seller-links-v1';
/** Made for the measurement; never the key of the installation, and not read from anywhere. */
export const TEST_KEY = sha256Of('seller-links measurement: this is no secret');
export const REPORT_FILE = fileURLToPath(new URL(`./reports/${LINKS_VERSION}-5301-5306.json`, import.meta.url));
const BACKEND = fileURLToPath(new URL('../../../', import.meta.url));

export const LIMITS = Object.freeze([
  'The sellers are simulated. How many families, accountants, rings and returning sellers there are, and what they share, are assumptions (`assumptions`), no findings. No number here says anything about real sellers.',
  'The share of honest sellers linked to a blocked one follows from the assumed share of groups with a blocked member (`honest.groups`). The rules cannot tell a relative with a joint account from a returning seller. Read `honestWhoKnowABlockedSeller`, which does not depend on that share, and `underOtherShares`: the same run weighted as if 1 in 12, 1 in 6 or 1 in 3 of the families, couples, offices, accountants and agencies had a blocked member. The verdict on the 1 % target holds under the assumed share only; `missedWhen` says from which share on it is missed, one share for all five kinds, with an interval from the same drawing of groups; 1 in that interval means never.',
  '`underOtherShares.assumedWithout`: every accountant and agency of the plan has a blocked client. For one without, the share of cases of the other kinds without a blocked member is taken, and one honest client more.',
  'Intervals, 95 %. `wilson`: returning sellers, who stand alone. `groups_resampled`: honest sellers, ring members and junk, whole groups drawn again 2,000 times with a fixed seed, because members of one group are not independent; with few groups (`groups`) it is rough and rather too narrow. `underOtherShares` draws groups again within each kind, for the share given.',
  '`wilson_over_groups`: nobody, or everybody, was a case, and drawing again would give an interval without width. The interval then takes each group as one seller. 0 cases mean none in so many groups, not that there are none: up to the upper end would still fit what was seen.',
  'Six runs of one simulator share its assumptions, so the real uncertainty is larger than any interval here.',
  '`atSignup` is what the rules say when a seller applies; that is when a link is assessed. `atEnd` asks again for everybody after the last sign-up, when all rings are complete and all blocked sellers are blocked. Ring members apply in any order; the first can never be found at its own sign-up.',
  'Every blocked seller of an honest group is blocked before the others apply, which is the worst case for them.',
  'Names, wording and time of sign-up are not compared by the rules. A returning seller who changes every detail cannot be found by any rule for links; how many do so is an assumption of the plan.',
  'Two known gaps for a returning seller who states the same number: with a letter O for a zero (one rewriting in eight) it is missed, and so it is under another country (register numbers, short numbers such as some document numbers, accounts whose bank codes do not fit the new country), because such numbers are compared within one country only. Real sellers may know better ways.',
  'The rule of S1 is no equal opponent: of the strong details it sees only the tax number, beside e-mail, phone and business name, and it compares the text as written. It knows no blocked sellers and no groups. Here a match counts when the other one is blocked, and a business name alone, which S1 calls weak, does not. It makes no difference between a link and a note, so compare it with `linkedOrNoted` too, not only with `linkedToBlocked`.',
  'Nobody changes a detail after the sign-up, and nobody is deleted. The database, its limits and its failures are not part of this.',
]);

const FILES = ['services/seller-risk/links/kinds.js', 'services/seller-risk/links/fingerprint.js', 'services/seller-risk/links/rules.js', 'services/seller-risk/links/groups.js', 'services/seller-risk/links/store.js', 'services/seller-risk/assess.js',
  'services/seller-risk/simulator/catalog.js', 'services/seller-risk/simulator/plan.js', 'services/seller-risk/simulator/links-plan.js', 'services/ato/simulator/rng.js', 'evaluation/safety/classifier/augment.js',
  ...['intervals', 'memory-store', 'measure', 'score'].map(f => `evaluation/seller-risk/links/${f}.js`)];
export const hashesNow = () => Object.fromEntries(FILES.map(f => [f, sha256Of(readFileSync(path.join(BACKEND, f)))]));

/** The duplicates that S1 would list: its own search, on the rows of the sellers so far. A match by business name alone is weak there. */
function duplicatesAmong(rows) {
  const FIELDS = ['email', 'phone', 'taxId', 'businessName'];
  const text = (v) => (v === '' || v === undefined ? null : String(v));   // as ->> gives it
  return async (seller) => {
    const raw = async () => [...rows.values()].filter(r => r.sellerId !== seller.sellerId && FIELDS.some(f => text(r[f]) !== null && text(r[f]) === text(seller[f])))
      .map(r => ({ seller_id: r.sellerId, ...Object.fromEntries(FIELDS.map(f => [f, text(r[f])])) }));
    const found = await duplicateFinder({ raw }, { isPostgres: () => true })(seller);
    return found.filter(r => ['email', 'phone', 'taxId'].some(f => r[f] !== null && r[f] === text(seller[f]))).map(r => r.seller_id);
  };
}

/**
 * Lets the sellers apply one after the other. Gets no label: only what is sent and who is blocked when.
 * @returns {Promise<{ atSignup: object, atEnd: object, unreadable: string[] }[]>} in the order of sellers; each look: { blocked, linkedBlocked: ids of
 *   blocked sellers over a strong link, group: ids, tooLarge, groupPartial: the wider circle was not read whole, duplicates: ids, blockedDuplicates: ids }
 */
export async function assessAll({ sellers, events, key = TEST_KEY }) {
  const store = createMemoryStore();
  const data = new Map(sellers.map(s => [s.sellerId, s]));
  const rows = new Map();
  const blocked = new Set();
  const duplicatesOf = duplicatesAmong(rows);

  async function look(sellerId) {
    const { links, crowds } = linksOf(store.around(sellerId));
    const group = await groupOf({ sellerId, simulated: true, neighbours: store.neighbours });
    // nothing fails in memory: an answer that cannot be read is an error of this code
    if (group.status !== 'done') throw fault('group_unavailable');
    const duplicates = await duplicatesOf(data.get(sellerId));
    return {
      blocked: blockedLinkOf({ links, crowds, group, partial: false }), linkedBlocked: links.filter(l => l.blocked && l.strength === 'strong').map(l => l.sellerId),
      group: group.members.map(m => m.sellerId), tooLarge: group.tooLarge, groupPartial: groupPartialOf(group), duplicates, blockedDuplicates: duplicates.filter(id => blocked.has(id)),
    };
  }

  const atSignup = new Map();
  for (const { type, sellerId } of events) {
    if (type === 'block') { store.block(sellerId); blocked.add(sellerId); continue; }
    const prints = fingerprintsOf(data.get(sellerId), { key });
    if (prints === null) throw fault('key_invalid');
    store.save(sellerId, prints);
    rows.set(sellerId, data.get(sellerId));
    atSignup.set(sellerId, await look(sellerId));
  }
  const results = [];
  for (const s of sellers) results.push({ atSignup: atSignup.get(s.sellerId), atEnd: await look(s.sellerId), unreadable: unreadableKinds(s) });
  return results;
}

const isDevelopment = (seeds) => seeds.length === LINK_DEVELOPMENT_SEEDS.length && LINK_DEVELOPMENT_SEEDS.every(s => seeds.includes(s));
/** 'development': exactly those seeds; 'trial': seeds under 100. */
export function assertSeeds(seeds, purpose) {
  if (!Array.isArray(seeds) || seeds.length === 0 || new Set(seeds).size !== seeds.length || !seeds.every(s => Number.isSafeInteger(s) && s >= 0)) throw fault('seeds_invalid');
  if (purpose === 'development' ? !isDevelopment(seeds) : seeds.some(s => s >= 100)) throw fault('seed_refused');
}

async function measure(seeds, development) {
  const rows = [];
  for (const seed of seeds) {
    const { sellers, events } = planLinks({ seed, development });
    const results = await assessAll({ sellers: sellers.map(s => s.sellerData), events });
    rows.push(...sellers.map((s, i) => ({ sellerId: s.sellerData.sellerId, truth: s.truth, result: results[i] })));
  }
  return scoreOf(rows);
}

/** Set by the plan, so no finding. */
const CHANGE_EVERYTHING = Object.freeze({ count: LINK_SHARES.returning.nothing, of: Object.values(LINK_SHARES.returning).reduce((n, x) => n + x, LINK_SHARES.junk.groups) });
const frame = ({ kind, seeds, results, commit = null }) => ({
  version: LINKS_VERSION, kind, seeds, sellersPerSeed: LINK_SHARES.sellers, commit, generatedAt: new Date().toISOString(), limits: [...LIMITS],
  ...results, assumptions: { targets: TARGETS, returningWhoChangeEverything: CHANGE_EVERYTHING, shares: LINK_SHARES, sharedDetails: SHARED_DETAILS }, hashes: hashesNow(),
});

/** Seeds under 100; the result is returned and nothing is written. */
export async function runTrial({ seeds, run = measure }) {
  assertSeeds(seeds, 'trial');
  return frame({ kind: 'trial', seeds, results: await run(seeds, false) });
}

/** The measurement, once per version. Every refusal comes before the first plan. */
export async function runDevelopment({ reportFile = REPORT_FILE, git = createGit(), run = measure } = {}) {
  if (existsSync(reportFile)) throw fault('links_report_exists');
  const { commit } = cleanState(git);
  const seeds = [...LINK_DEVELOPMENT_SEEDS];
  assertSeeds(seeds, 'development');
  const report = frame({ kind: 'development', seeds, commit, results: await run(seeds, true) });
  const after = git.state();
  if (after.commit !== commit || after.changed.length > 0) throw fault('tree_changed_during_run');
  mkdirSync(path.dirname(reportFile), { recursive: true });
  writeOnce(reportFile, report, 'links_report_exists');
  return report;
}
