// R4 / ruling 13: no emitted value separates attack from benign by construction. Every value class an attack checkout or
// its issuer result shows also occurs in benign traffic (two seeds), and the event shapes are identical.
import { describe, it, expect } from 'vitest';
import { planRun } from '../simulator/plan.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { binInfo } from '../bins.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC } from '../constants.js';
import { shipBillKind } from '../../../agents/core/payment-risk/features.js';

const hasher = createKeyedHasher('cd'.repeat(32));
const MERCHANTS = Array.from({ length: 8 }, (_, i) => `SLR-L${String.fromCharCode(65 + i)}`);
const LINKED = [{ ip: '198.19.4.7', networkType: 'hosting', country: 'NL' }, { ip: '198.18.2.2', networkType: 'vpn', country: 'DE' }];
const DAY = 86400e3;

function classes(seed) {
  const p = planRun({ runId: `PSIM-${seed}-20261210T1200`, seed, hasher, merchants: MERCHANTS, buyers: 80, anchorMs: Date.parse('2026-12-10T12:00:00.000Z'), minutes: 60, historyDays: 7, atoLinked: LINKED });
  const attackIds = new Set(p.labels.filter(l => l.pattern !== 'friendly_fraud').flatMap(l => l.checkoutIds));
  const issuerOf = new Map(p.events.filter(e => e.topic === ISSUER_TOPIC).map(e => [e.value.checkoutId, e.value]));
  const sets = { attack: {}, benign: {} };
  const add = (side, k, v) => { (sets[side][k] ||= new Set()).add(String(v)); };
  const shipCount = new Map();
  for (const e of p.events.filter(x => x.topic === CHECKOUT_TOPIC)) {
    const v = e.value; const side = attackIds.has(v.checkoutId) ? 'attack' : 'benign';
    const set = shipCount.get(v.shipping.hash) || new Set(); set.add(v.buyerId); shipCount.set(v.shipping.hash, set);
    const i = issuerOf.get(v.checkoutId);
    const age = (Date.parse(v.ts) - Date.parse(v.account.createdAt)) / DAY;
    const cls = i.decision === 'approved' ? 'approved' : i.decision === 'not_authorized' ? 'not_authorized' : `declined:${i.responseCode}`;
    const pairs = [['networkType', v.network.networkType], ['resaleClass', v.items.resaleClass], ['cardType', binInfo(v.card.bin).type], ['channel', v.channel],
      ['itemCount', v.items.count], ['small', v.amount.value <= 5], ['ageBucket', age < 3 ? 'lt3' : age < 30 ? 'lt30' : 'old'], ['bin', v.card.bin],
      ['ship', v.billing.hash === v.shipping.hash ? 'none' : v.billing.country === v.shipping.country ? 'same' : 'cross'], ['binIpCountry', binInfo(v.card.bin).country === v.network.ipCountry],
      ['merchant', v.merchantId], ['issuer', cls], ['threeDS', i.threeDS.outcome], ['keys', Object.keys(v).sort().join(',')]];
    for (const [k, val] of pairs) add(side, k, val);
    add(side, 'linkedIp', LINKED.some(l => l.ip === v.ip));
  }
  return { sets, shipCount, p, attackIds };
}

describe('simulator leakage', () => {
  for (const seed of [101, 202]) {
    it(`seed ${seed}: every attack value class also occurs in benign traffic`, () => {
      const { sets } = classes(seed);
      for (const [k, values] of Object.entries(sets.attack)) for (const v of values) expect(sets.benign[k]?.has(v), `${k}=${v}`).toBe(true);
    });
    it(`seed ${seed}: shared shipping addresses also occur among benign accounts (households)`, () => {
      const { shipCount, p, attackIds } = classes(seed);
      const benignShared = [...shipCount.entries()].filter(([hash, buyers]) => buyers.size > 1 && p.events.some(e => e.topic === CHECKOUT_TOPIC && e.value.shipping.hash === hash && !attackIds.has(e.value.checkoutId)));
      expect(benignShared.length).toBeGreaterThan(0);
    });
  }
  it('the issuer event shape is identical for attack and benign checkouts', () => {
    const { p, attackIds } = classes(101);
    const shapes = (side) => new Set(p.events.filter(e => e.topic === ISSUER_TOPIC && attackIds.has(e.value.checkoutId) === side).map(e => Object.keys(e.value).sort().join(',')));
    expect(shapes(true)).toEqual(shapes(false));
  });
});

// Generic single-field gate (fix round 1): for EVERY scalar payload field and a set of derived views (sub-hour remainders,
// country mismatches, amount buckets and thresholds, account-age thresholds, issuer latency), no value may be
// attack-only (support >= 10 attack checkouts, zero benign). The fixed `pairs` list above could not see fields nobody
// thought of; this walks the payload itself. Checked pooled over 5 seeds and per seed.
const HOUR = 3600e3;
// Allow-list of fields exempt from the gate, each a legitimate mechanism and not a payload tell:
//  - entity identifiers (keyed hashes, tokens, ids, ip, last4): attack-only VALUES are expected, because one probing device /
//    card / address reused across many checkouts is exactly what the scorer's velocity and linkage features measure; the
//    scorer computes those from history, they are not separating payload fields.
//  - raw timestamps (ts, account.createdAt): unique per row as VALUES. What is and is not covered: single-row remainders of
//    ts / createdAt, account age and issuer latency are gated as views; the SPACING between rows is gated through the
//    cross-row views "events on one device / account sharing ts % 1000 (or % 60000), >= 3". Nothing else about ts is gated
//    (it is the clock the scorer's velocity windows run on).
const ALLOW_LISTED_FIELDS = new Set(['eventId', 'checkoutId', 'runId', 'buyerId', 'ts', 'account.createdAt', 'card.token', 'card.fingerprint', 'card.last4', 'device.fingerprint', 'ip', 'billing.hash', 'shipping.hash']);
const GATE_SEEDS = [101, 202, 7, 55, 9];

function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') flatten(v, path, out); else out[path] = v;
  }
  return out;
}

function gateRows(seed) {
  const p = planRun({ runId: `PSIM-${seed}-20261210T1200`, seed, hasher, merchants: MERCHANTS, buyers: 80, anchorMs: Date.parse('2026-12-10T12:00:00.000Z'), minutes: 60, historyDays: 7, atoLinked: LINKED });
  const attackIds = new Set(p.labels.filter(l => l.pattern !== 'friendly_fraud').flatMap(l => l.checkoutIds));
  const issuerOf = new Map(p.events.filter(e => e.topic === ISSUER_TOPIC).map(e => [e.value.checkoutId, e.value]));
  const checkouts = p.events.filter(e => e.topic === CHECKOUT_TOPIC);
  const sharing = new Map();   // "<entity>|<modulus>|<remainder>" -> events of that device / account with that ts remainder
  const keysOf = (v) => [['dev', v.device.fingerprint], ['acct', v.buyerId]].flatMap(([n, id]) => [1000, 60000].map(m => `${n}|${m}|${id}|${Date.parse(v.ts) % m}`));
  for (const { value: v } of checkouts) for (const k of keysOf(v)) sharing.set(k, (sharing.get(k) || 0) + 1);
  return checkouts.map(({ value: v }) => {
    const i = issuerOf.get(v.checkoutId);
    const f = flatten(v);
    for (const k of Object.keys(f)) if (ALLOW_LISTED_FIELDS.has(k)) delete f[k];
    for (const [k, x] of Object.entries({ decision: i.decision, responseCode: i.responseCode, threeDS: i.threeDS.outcome, liabilityShift: i.liabilityShift })) f[`issuer.${k}`] = x;
    const created = Date.parse(v.account.createdAt); const ts = Date.parse(v.ts); const ageDays = (ts - created) / DAY; const amt = v.amount.value;
    const cardCountry = binInfo(v.card.bin).country;
    const views = {
      'createdAt.onTheHour': created % HOUR === 0, 'createdAt.wholeSecond': created % 1000 === 0, 'ts.wholeSecond': ts % 1000 === 0,
      'account!=billing country': v.account.country !== v.billing.country, 'account!=card country': v.account.country !== cardCountry,
      'account!=ip country': v.account.country !== v.network.ipCountry, 'billing!=shipping country': v.billing.country !== v.shipping.country,
      'billing!=shipping address': v.billing.hash !== v.shipping.hash, 'card!=ip country': cardCountry !== v.network.ipCountry,
      'amount bucket100': Math.floor(amt / 100), 'amount wholeDollars': Math.round(amt * 100) % 100 === 0, 'amount multipleOf10': Math.round(amt * 100) % 1000 === 0,
      'issuer latency s': Math.floor((Date.parse(i.ts) - ts) / 1000),
      // spacing between rows: bursts whose gaps are whole seconds / minutes share a remainder (card testing, BIN attack, retries)
      'device >=3 events share ts%1000': sharing.get(`dev|1000|${v.device.fingerprint}|${ts % 1000}`) >= 3,
      'account >=3 events share ts%1000': sharing.get(`acct|1000|${v.buyerId}|${ts % 1000}`) >= 3,
      'device >=3 events share ts%60000': sharing.get(`dev|60000|${v.device.fingerprint}|${ts % 60000}`) >= 3,
      'account >=3 events share ts%60000': sharing.get(`acct|60000|${v.buyerId}|${ts % 60000}`) >= 3
    };
    for (let t = 0; t <= 2000; t += 50) views[`amount>${t}`] = amt > t;
    for (const t of [1, 2, 5, 10, 25, 50, 100]) views[`amount<${t}`] = amt < t;
    for (const t of [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 7, 10, 14, 30, 90, 365]) { views[`age>${t}d`] = ageDays > t; views[`age<${t}d`] = ageDays < t; }
    const issuerClass = i.decision === 'declined' ? `declined:${i.responseCode}` : i.decision;
    const dims = {
      age: ageDays < 3 ? 'age<3d' : ageDays < 30 ? 'age<30d' : 'age>=30d',
      category: `cat:${v.items.resaleClass}`, amount: amt <= 5 ? 'amt<=5' : amt < 50 ? 'amt<50' : amt < 250 ? 'amt<250' : amt < 900 ? 'amt<900' : 'amt>=900',
      ipType: `ip:${v.network.networkType}`, cardType: `card:${binInfo(v.card.bin).type}`, mismatch: v.account.country !== v.billing.country ? 'acct!=billing' : 'acct==billing', issuer: issuerClass,
      ship: `ship:${shipBillKind(v.billing, v.shipping)}`, shipCountry: v.billing.country !== v.shipping.country ? 'bill!=ship country' : 'bill==ship country',
      linkedIp: LINKED.some(l => l.ip === v.ip) ? 'atoLinkedIp' : 'notLinkedIp'
    };
    return { attack: attackIds.has(v.checkoutId), dims, cells: { ...Object.fromEntries(Object.entries(f).map(([k, x]) => [`field ${k}`, x])), ...Object.fromEntries(Object.entries(views).map(([k, x]) => [`view ${k}`, x])) } };
  });
}

function attackOnlyCells(rows) {
  const tally = new Map();
  for (const r of rows) for (const [k, x] of Object.entries(r.cells)) {
    const key = `${k} = ${JSON.stringify(x)}`;
    const t = tally.get(key) || { attack: 0, benign: 0 };
    t[r.attack ? 'attack' : 'benign']++;
    tally.set(key, t);
  }
  return [...tally].filter(([, t]) => t.attack >= 10 && t.benign === 0).map(([key, t]) => `${key} (attack ${t.attack}, benign 0)`);
}

// Pairwise gate: conjunctions a scorer or model could combine (single-field gates cannot see them). Curated pairs:
//  account-age band x {item category, amount bucket, ip type, card type (prepaid included), issuer result}  (young-account lookalikes)
//  ip type x {amount bucket, category}   card type x amount bucket   country mismatch x ip type
//  account-age band x {shipping kind, billing/shipping country mismatch}, shipping kind x {ip type, ATO-linked ip}
//  (final review I1: young account x ship elsewhere was attack-only and is made of two scored features)
const PAIRS = [['age', 'category'], ['age', 'amount'], ['age', 'ipType'], ['age', 'cardType'], ['age', 'issuer'], ['ipType', 'amount'], ['ipType', 'category'], ['cardType', 'amount'], ['mismatch', 'ipType'],
  ['age', 'ship'], ['age', 'shipCountry'], ['ship', 'ipType'], ['ship', 'linkedIp']];
// Allow-listed pair cells (legitimate mechanisms, each needs a justification). None today: every cell must have benign support.
const ALLOW_PAIR_CELLS = new Set([]);
function attackOnlyPairs(rows) {
  const tally = new Map();
  for (const r of rows) for (const [a, b] of PAIRS) {
    const key = `${r.dims[a]} x ${r.dims[b]}`;
    const t = tally.get(key) || { attack: 0, benign: 0 };
    t[r.attack ? 'attack' : 'benign']++;
    tally.set(key, t);
  }
  return [...tally].filter(([k, t]) => t.attack >= 10 && t.benign === 0 && !ALLOW_PAIR_CELLS.has(k)).map(([k, t]) => `${k} (attack ${t.attack}, benign 0)`);
}

describe('simulator leakage: generic single-field gate', () => {
  const perSeed = GATE_SEEDS.map(gateRows);
  it('no scalar payload field value or derived view is attack-only (pooled over seeds)', () => {
    expect(attackOnlyCells(perSeed.flat())).toEqual([]);
  });
  for (const [n, rows] of perSeed.entries()) {
    it(`seed ${GATE_SEEDS[n]}: no attack-only value with support >= 10`, () => {
      // a bin_attack enumerates ONE BIN, so within a seed its billing / shipping / ip country concentrate on that BIN's
      // country (sometimes with card_testing or stolen_card): a mechanism, not a fixed tell. Country values are therefore
      // gated on the pooled run only.
      expect(attackOnlyCells(rows).filter(c => !/^field (account\.country|billing\.country|shipping\.country|network\.ipCountry) /.test(c))).toEqual([]);
    });
  }
  it('is not vacuous: it covers many cells and flags a planted tell', () => {
    const rows = perSeed.flat();
    expect(new Set(rows.flatMap(r => Object.keys(r.cells))).size).toBeGreaterThan(60);
    const planted = rows.map(r => ({ attack: r.attack, cells: { ...r.cells, 'view planted': r.attack } }));
    expect(attackOnlyCells(planted)).toContain('view planted = true (attack ' + rows.filter(r => r.attack).length + ', benign 0)');
  });
});

describe('simulator leakage: pairwise gate', () => {
  const rows = GATE_SEEDS.flatMap(gateRows);
  it('no curated field-pair cell is attack-only (support >= 10, pooled over 5 seeds)', () => {
    expect(attackOnlyPairs(rows)).toEqual([]);
  });
  it('is live: flags a planted pairwise tell (young account x one category, attack only)', () => {
    const planted = rows.map(r => ({ ...r, dims: { ...r.dims, category: r.attack && r.dims.age === 'age<3d' ? 'cat:planted' : r.dims.category } }));
    expect(attackOnlyPairs(planted).some(c => c.startsWith('age<3d x cat:planted'))).toBe(true);
  });
  it('is live at low support: a planted cell with exactly 10 attack rows and no benign is flagged', () => {
    let n = 0;
    const planted = rows.map(r => (r.attack && n++ < 10 ? { ...r, dims: Object.fromEntries(Object.keys(r.dims).map(k => [k, `planted:${k}`])) } : r));
    const flagged = attackOnlyPairs(planted);
    expect(flagged).toContain('planted:age x planted:category (attack 10, benign 0)');
  });
});
