// backend/services/seller-risk/simulator/links-plan.js — the seeded plan of sellers who share details (plan S2 Task 5): rings, banned
// sellers who return, junk sign-ups round a banned seller, and honest people who share something for a good reason. An addition to
// plan.js, whose own plans stay as they are. Pure. Every seller is first built as an ordinary one by the same function; then details are
// shared, and only then some are written in another way, by honest sellers too. The label is in `truth` only.
import { createRng } from '../../ato/simulator/rng.js';
import { COUNTRIES, SANCTIONED_NAMES } from './catalog.js';
import { buildSeller, deepFreeze, makers } from './plan.js';

/** For the one measurement of S2, by the controller. */
export const LINK_DEVELOPMENT_SEEDS = Object.freeze([5301, 5302, 5303, 5304, 5305, 5306]);
/** Used up by S1 and its live run, or kept for S3. */
export const REFUSED_SEEDS = Object.freeze([5101, 5102, 5103, 5104, 5105, 5106, 5201, 5202, 5203, 5204, 5205, 5206, 5071]);

export const RETURN_CLASSES = Object.freeze(['one_strong_detail', 'strong_detail_rewritten', 'behind_junk_crowd', 'only_email_or_phone', 'only_weak_details', 'nothing']);
/** The returning sellers who keep one strong detail, however it is written and whoever else has it. */
export const KEEPS_STRONG = Object.freeze(['one_strong_detail', 'strong_detail_rewritten', 'behind_junk_crowd']);
export const HONEST_GROUPS = Object.freeze(['joint_account', 'shared_phone', 'shared_office', 'accountant', 'agency', 'two_shops', 'equal_business_name', 'new_tenant']);
/** The kinds of honest groups that can have a fraudster among them; a new tenant always follows one. */
export const MAY_KNOW_BLOCKED = Object.freeze(['joint_account', 'shared_phone', 'shared_office', 'accountant', 'agency']);

/**
 * ASSUMPTIONS, not market data: nobody has counted these. They were set before the first measurement. The figures for honest sellers
 * linked to a blocked one follow directly from `groupsWithBlocked` and the numbers of groups: they say how the rules treat such people,
 * not how many of them there are.
 */
export const LINK_SHARES = deepFreeze({
  sellers: 450,                                 // per seed, filled up with ordinary ones
  rings: { groups: 3, size: [3, 8], withBlocked: 0.5 },   // neighbours in the chain share an account or a document in turn, and they apply in any order; in about half of them one member gets blocked
  returning: { one_strong_detail: 12, strong_detail_rewritten: 6, only_email_or_phone: 5, only_weak_details: 5, nothing: 5 },   // one more behind each junk crowd
  returnsElsewhere: 0.2,                        // states another country the second time
  junk: { groups: 1, size: [8, 14] },           // sign-ups with a strong detail of a blocked seller; with ten holders besides the returning one it is a crowd
  // honest groups; size: sellers in the group
  joint_account: { groups: 6, size: [2, 3] }, shared_phone: { groups: 6, size: [2, 2] }, shared_office: { groups: 3, size: [3, 9] },
  accountant: { groups: 1, size: [5, 30] }, agency: { groups: 1, size: [5, 30] },
  two_shops: { groups: 6, size: [2, 2] }, equal_business_name: { groups: 4, size: [2, 3] },
  new_tenant: { groups: 5, size: [2, 2] },      // the first one is the banned seller who lived there before
  // of the families, couples, offices, accountants and agencies, at least one of each, which makes 1 in 6 families and couples, 1 in 3 offices,
  // and every accountant and agency; the measurement also gives the figures for other shares
  groupsWithBlocked: 0.2,                       // one member is a fraudster and is blocked before the others apply
  writtenDifferently: 0.1,                      // of all other sellers: one number typed or pasted in another way
});
/** What the members of an honest group have in common: [detail, chance for the group]. ASSUMPTIONS too. */
export const SHARED_DETAILS = deepFreeze({
  joint_account: [['accountNumber', 1], ['address', 0.9], ['phone', 0.3]],
  shared_phone: [['phone', 1], ['address', 0.8], ['ipAddress', 0.5]],
  shared_office: [['address', 1], ['ipAddress', 0.7]],
  accountant: [['phone', 1], ['email', 0.6]],
  agency: [['email', 1], ['phone', 0.5], ['ipAddress', 0.5]],
  two_shops: [['documentNumber', 1], ['taxId', 0.8], ['accountNumber', 0.7], ['phone', 0.8], ['email', 0.6], ['address', 0.7]],
  equal_business_name: [['businessName', 1]],
  new_tenant: [['address', 1]],
});
const STRONG_FIELDS = ['accountNumber', 'documentNumber', 'taxId', 'businessRegistrationNumber'];
const CONTACT_FIELDS = ['email', 'phone'];
const WEAK_FIELDS = ['address', 'ipAddress', 'website', 'businessName'];
/** Fields that go along with a detail: an account has a bank and a holder. */
const COMPANIONS = { accountNumber: ['routingNumber', 'bankName', 'accountHolderName'], documentNumber: ['documentType', 'accountHolderName'] };

const bare = (v) => v.replace(/[^\p{L}\p{N}]/gu, '');
const LABELS = { accountNumber: 'Account no.', documentNumber: 'Document No:', taxId: 'Tax ID', businessRegistrationNumber: 'Registration No.' };
/** Other ways to write a number; null when one does not fit. The last one, a letter for a digit, is a known gap of the comparison. */
export const REWRITINGS = Object.freeze({
  spaced: v => bare(v).replace(/(.{3})(?=.)/gu, '$1 '),
  dotted: v => bare(v).replace(/(.{4})(?=.)/gu, '$1.'),
  lower_case: v => v.toLowerCase(),
  labelled: (v, field) => `${LABELS[field]} ${v}`,
  full_width: v => v.replace(/\d/g, d => String.fromCharCode(0xff10 + Number(d))),
  zero_width: v => `${v.slice(0, 3)}\u200b${v.slice(3)}`,
  json_number: v => (/^[1-9]\d{0,14}$/.test(v) ? Number(v) : null),
  letter_for_digit: v => v.replace(/0(?!.*0)/, 'O'),
});

const fault = (code) => Object.assign(new Error(code), { code });
export function assertLinkSeed(seed, development = false) {
  if (!Number.isSafeInteger(seed) || seed < 0) throw fault('seed_invalid');
  if (REFUSED_SEEDS.includes(seed) || (LINK_DEVELOPMENT_SEEDS.includes(seed) && development !== true)) throw fault('seed_refused');
}

const isStated = (seller, field) => seller.sellerData[field] !== '';
function give(from, to, field) {
  for (const f of [field, ...(COMPANIONS[field] ?? [])]) to.sellerData[f] = from.sellerData[f];
}
function rewrite(rng, { sellerData, truth }, field) {
  const value = sellerData[field];
  const ways = Object.entries(REWRITINGS).map(([name, write]) => [name, write(value, field)]).filter(([, text]) => text !== null && text !== value);
  [truth.rewritten, sellerData[field]] = rng.pick(ways);
}

/** Makers of groups: { members in the order of sign-up, blocked: the one that gets blocked or null, soon: before the next one applies }. */
function groupMakers(rng, make) {
  const ctx = { rng, make, sanctionsList: SANCTIONED_NAMES };
  const country = () => rng.pick(COUNTRIES);
  const seller = (cls, role, options = {}) => ({
    sellerData: buildSeller(ctx, 'ordinary', options).sellerData,
    truth: { class: cls, role, group: null, returned: null, predecessor: null, knowsBlocked: false, kept: [], rewritten: null },
  });
  const registered = (build) => {
    for (let i = 0; i < 200; i++) { const s = build(); if (isStated(s, 'businessRegistrationNumber')) return s; }
    throw fault('values_exhausted');
  };
  const several = (n, build) => Array.from({ length: n }, (_, i) => build(i));

  function ring() {
    const at = country();
    const members = several(rng.int(...LINK_SHARES.rings.size), () => seller('fraud', 'ring', { country: at }));
    const first = rng.int(0, 1);
    members.slice(1).forEach((m, i) => give(members[i], m, ['accountNumber', 'documentNumber'][(first + i) % 2]));
    // in the order of the chain everybody would find a neighbour there already
    return { members: rng.shuffle(members), blocked: rng.chance(LINK_SHARES.rings.withBlocked) ? rng.pick(members) : null, soon: false };
  }
  function returning(cls, strong) {
    const at = country();
    const build = strong === 'businessRegistrationNumber' ? registered : (f) => f();
    const banned = build(() => seller('fraud', 'banned', { country: at }));
    const back = build(() => seller('fraud', 'returning', { country: rng.chance(LINK_SHARES.returnsElsewhere) ? country() : at }));
    const some = (fields) => { const stated = rng.shuffle(fields.filter(f => isStated(banned, f))); return stated.slice(0, rng.int(1, stated.length)); };
    const kept = KEEPS_STRONG.includes(cls) ? [strong] : cls === 'only_email_or_phone' ? some(CONTACT_FIELDS) : cls === 'only_weak_details' ? some(WEAK_FIELDS) : [];
    kept.forEach(f => give(banned, back, f));
    if (cls === 'strong_detail_rewritten') rewrite(rng, back, strong);
    Object.assign(back.truth, { returned: cls, predecessor: banned, kept });
    return { members: [banned, back], blocked: banned, soon: true };
  }
  function junk() {
    const strong = rng.pick(['accountNumber', 'documentNumber']);
    const { members: [banned, back] } = returning('behind_junk_crowd', strong);
    const crowd = several(rng.int(...LINK_SHARES.junk.size), () => seller('fraud', 'junk'));
    crowd.forEach(s => give(banned, s, strong));
    return { members: [banned, ...crowd, back], blocked: banned, soon: true };
  }
  function honest(kind, withBlocked) {
    const at = country();
    const members = several(rng.int(...LINK_SHARES[kind].size), i => (withBlocked && i === 0 ? seller('fraud', 'banned', { country: at }) : seller('honest', kind, { country: at })));
    const [first, ...others] = members;
    for (const [field, chance] of SHARED_DETAILS[kind]) if (rng.chance(chance)) others.forEach(m => give(first, m, field));
    if (withBlocked) others.forEach(m => { m.truth.knowsBlocked = true; });
    return { members, blocked: withBlocked ? first : null, soon: true };
  }
  return { several, ring, returning, junk, honest, ordinary: () => ({ members: [seller('honest', 'ordinary')], blocked: null, soon: false }) };
}

/** Sign-ups and blocks of one group at random moments between 0 and 1. */
function momentsOf(rng, { members, blocked, soon }) {
  const at = members.map(() => rng.next()).sort((a, b) => a - b);
  const signups = members.map((s, i) => ({ type: 'signup', seller: s, at: at[i] }));
  if (!blocked) return signups;
  const i = members.indexOf(blocked);
  const until = soon ? at[i + 1] : 1;
  return [...signups, { type: 'block', seller: blocked, at: at[i] + (until - at[i]) * (0.01 + 0.98 * rng.next()) }];
}

/**
 * @param {{ seed: number, development?: boolean }} options development: true allows the seeds of the one measurement
 * @returns {{ runId: string, sellers: { sellerData: object, truth: object }[], events: { type: 'signup'|'block', sellerId: string }[] }} frozen;
 *   sellers in the order of sign-up. truth: class; role ('ring', 'banned', 'returning', 'junk', 'ordinary' or one of HONEST_GROUPS); group; returned:
 *   one of RETURN_CLASSES; predecessor: id of the banned one; knowsBlocked: honest, in a group with a blocked seller; kept; rewritten.
 */
export function planLinks({ seed, development = false }) {
  assertLinkSeed(seed, development);
  const rng = createRng(`seller-links-plan:${seed}`);
  const { several, ring, returning, junk, honest, ordinary } = groupMakers(rng, makers(rng));

  const groups = [
    ...several(LINK_SHARES.rings.groups, ring),
    ...several(LINK_SHARES.junk.groups, junk),
    ...Object.entries(LINK_SHARES.returning).flatMap(([cls, n]) => {
      const start = rng.int(0, STRONG_FIELDS.length - 1);   // the strong details go round
      return several(n, i => returning(cls, STRONG_FIELDS[(start + i) % STRONG_FIELDS.length]));
    }),
    ...HONEST_GROUPS.flatMap(kind => {
      const n = LINK_SHARES[kind].groups;
      const withBlocked = kind === 'new_tenant' ? n : MAY_KNOW_BLOCKED.includes(kind) ? Math.max(1, Math.round(n * LINK_SHARES.groupsWithBlocked)) : 0;
      return several(n, i => honest(kind, i < withBlocked));
    }),
  ];
  groups.push(...several(LINK_SHARES.sellers - groups.reduce((n, g) => n + g.members.length, 0), ordinary));
  groups.forEach(({ members }, g) => { if (members.length > 1) members.forEach(s => { s.truth.group = g; }); });

  // the class of a returning seller says whether a number was rewritten
  for (const s of groups.flatMap(g => g.members)) {
    if (s.truth.role !== 'returning' && rng.chance(LINK_SHARES.writtenDifferently)) rewrite(rng, s, rng.pick(STRONG_FIELDS.filter(f => isStated(s, f))));
  }

  const timeline = groups.flatMap(g => momentsOf(rng, g)).sort((a, b) => a.at - b.at);
  const runId = `SIM-LINKS-${seed}`;
  const sellers = timeline.filter(e => e.type === 'signup').map(e => e.seller);
  sellers.forEach((s, i) => { s.sellerData.sellerId = `SLR-${runId}-${String(i).padStart(4, '0')}`; });
  for (const { truth } of sellers) truth.predecessor = truth.predecessor?.sellerData.sellerId ?? null;
  return deepFreeze({ runId, sellers, events: timeline.map(({ type, seller }) => ({ type, sellerId: seller.sellerData.sellerId })) });
}
