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
import { blockedLinkOf, linksOf } from '../../../services/seller-risk/links/rules.js';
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
  'The share of honest sellers linked to a blocked one follows directly from the assumed number of families with a joint account and a blocked member. The rules cannot tell such a relative from a returning seller. Read `honestWhoKnowABlockedSeller`: it does not depend on how many of them there are.',
  'The intervals treat sellers as independent. Members of one group are not, and six runs of one simulator share its assumptions, so the real uncertainty is larger.',
  '`atSignup` is what the rules say when a seller applies; that is when a link is assessed. `atEnd` asks again for everybody after the last sign-up, when all blocked sellers are blocked.',
  'Every blocked seller of an honest group is blocked before the others apply, which is the worst case for them.',
  'Names, wording and time of sign-up are not compared by the rules. A returning seller who changes every detail cannot be found by any rule for links.',
  'One rewriting in eight (a letter O for a zero) is a known gap of the comparison, others only for some numbers. Real sellers may know better ways.',
  'The rule of S1 knows no blocked sellers and no groups: it only lists sellers with an equal e-mail, phone, tax number or business name. Here a match counts when the other one is blocked, and a business name alone, which S1 calls weak, does not.',
  'Nobody changes a detail after the sign-up, and nobody is deleted. The database, its limits and its failures are not part of this.',
]);

const FILES = ['services/seller-risk/links/kinds.js', 'services/seller-risk/links/fingerprint.js', 'services/seller-risk/links/rules.js', 'services/seller-risk/links/groups.js', 'services/seller-risk/links/store.js', 'services/seller-risk/assess.js',
  'services/seller-risk/simulator/catalog.js', 'services/seller-risk/simulator/plan.js', 'services/seller-risk/simulator/links-plan.js', 'services/ato/simulator/rng.js', 'evaluation/safety/classifier/augment.js',
  ...['memory-store', 'measure', 'score'].map(f => `evaluation/seller-risk/links/${f}.js`)];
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
 *   blocked sellers over a strong link, group: ids, tooLarge, duplicates: ids, blockedDuplicates: ids }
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
    if (group.status !== 'done') throw fault('group_unavailable');
    const duplicates = await duplicatesOf(data.get(sellerId));
    return {
      blocked: blockedLinkOf({ links, crowds, group, partial: false }), linkedBlocked: links.filter(l => l.blocked && l.strength === 'strong').map(l => l.sellerId),
      group: group.members.map(m => m.sellerId), tooLarge: group.tooLarge, duplicates, blockedDuplicates: duplicates.filter(id => blocked.has(id)),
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

const frame = ({ kind, seeds, results, commit = null }) => ({
  version: LINKS_VERSION, kind, seeds, sellersPerSeed: LINK_SHARES.sellers, commit, generatedAt: new Date().toISOString(), limits: [...LIMITS],
  ...results, assumptions: { targets: TARGETS, shares: LINK_SHARES, sharedDetails: SHARED_DETAILS }, hashes: hashesNow(),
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
