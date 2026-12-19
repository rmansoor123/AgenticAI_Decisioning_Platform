// backend/evaluation/payments/parity-fixture.js
/**
 * Node <-> Python parity (plan P4 ruling 4). exportEvent / exportInputs are the plain views of what features.js reads
 * (the scored, enriched event and the gathered history rows): no card token, last 4, merchant, run id or label. A history row
 * keeps only ROW_KEYS (the fields computeRaw reads from a row: ts, accountId, cardFingerprint, deviceKey, amount, issuer). The fixture
 * is captured from the production scoring path (scoreCheckout's onInputs / onFeatures through the real ingestion replay) on
 * PAY_PARITY_SEED, plus hand-made edge cases; ids are synthetic and every keyed hash is under the evaluation-only key.
 * Every replay case is checked against the live capture: the features recomputed from the export views must equal the
 * signal the production path computed (export_not_faithful otherwise), so the views drop nothing the features read.
 * Regenerate: node backend/evaluation/payments/parity-fixture.js --write
 */
import { writeFileSync } from 'fs';
import { isDeepStrictEqual } from 'util';
import { fileURLToPath } from 'url';
import path from 'path';
import { computeFeatures, FEATURES_VERSION } from '../../agents/core/payment-risk/features.js';
import { MODEL_FEATURE_IDS, toModelVector } from '../../agents/core/payment-risk/model-vector.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { CHECKOUT_TOPIC } from '../../services/payments/constants.js';
import { planFor } from './datasets.js';
import { replayPaymentsPlan } from './replay.js';
import { EVAL_SECRET, PAY_PARITY_SEED } from './seeds.js';

export const FIXTURE_PATH = fileURLToPath(new URL('../../ml-training/payments/fixtures/feature-parity.json', import.meta.url));
const pick = (o, keys) => (o && typeof o === 'object' ? Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k] ?? null])) : null);
const issuerView = (i) => (i ? pick(i, ISSUER_KEYS) : null);
/** The history-row fields features.js reads (computeRaw: r.ts, r.accountId, r.cardFingerprint, r.deviceKey, r.amount; r.issuer
 *  through issuerView). checkoutId, ipKey, bin and shippingHash select rows in context.js but are never read from a row. */
export const ROW_KEYS = Object.freeze(['ts', 'accountId', 'cardFingerprint', 'deviceKey', 'amount']);
export const ISSUER_KEYS = Object.freeze(['ts', 'decision', 'responseCode', 'threeDS']);
const INPUT_KEYS = ['byCard', 'byDevice', 'byIp', 'byBin', 'byShipping', 'byAccount'];

export function exportEvent(e) {
  return {
    checkoutId: e.checkoutId ?? null, ts: e.ts, accountId: e.accountId ?? null, amount: e.amount ?? null,
    card: pick(e.card, ['fingerprint', 'bin']), cardInfo: pick(e.cardInfo, ['type', 'country']),
    deviceKey: e.deviceKey ?? null, ipKey: e.ipKey ?? null,
    billing: pick(e.billing, ['hash', 'country']), shipping: pick(e.shipping, ['hash', 'country']),
    account: pick(e.account, ['createdAt']), network: pick(e.network, ['ipCountry', 'networkType']), items: pick(e.items, ['resaleClass'])
  };
}

export function exportInputs(inputs) {
  const out = {};
  for (const k of INPUT_KEYS) out[k] = (inputs?.[k] || []).map(r => ({ ...pick(r, ROW_KEYS), issuer: issuerView(r.issuer) }));
  out.linkage = inputs?.linkage && typeof inputs.linkage.linked === 'boolean' ? { linked: inputs.linkage.linked } : null;
  return out;
}

const caseOf = (id, kind, event, inputs) => {
  const { signal } = computeFeatures(event, inputs);
  return { id, kind, event, inputs, signal, vector: toModelVector(signal) };
};

/** Replay cases: `perPattern` checkouts of each pattern and `benign` benign ones, in plan (ts) order, from one seed. */
export async function buildParityCases({ seed = PAY_PARITY_SEED, perPattern = 20, benign = 60 } = {}) {
  const { plan, fixture } = planFor(seed);
  const captured = new Map();
  const live = new Map();
  await replayPaymentsPlan({
    plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows,
    capture: (id, f) => live.set(id, f.signal),
    captureInputs: (id, inputs, event) => captured.set(id, { event: exportEvent(event), inputs: exportInputs(inputs) })
  });
  const patternOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const taken = new Map();
  const out = [];
  for (const ev of plan.events) {
    if (ev.topic !== CHECKOUT_TOPIC || !captured.has(ev.value.checkoutId)) continue;
    const kind = patternOf.has(ev.value.checkoutId) ? `pattern:${patternOf.get(ev.value.checkoutId)}` : 'benign';
    const n = taken.get(kind) || 0;
    if (n >= (kind === 'benign' ? benign : perPattern)) continue;
    taken.set(kind, n + 1);
    const { event, inputs } = captured.get(ev.value.checkoutId);
    const c = caseOf(`r${String(out.length).padStart(3, '0')}`, kind, event, inputs);
    if (!isDeepStrictEqual(c.signal, live.get(ev.value.checkoutId))) throw Object.assign(new Error(`parity case ${c.id}: the export views do not reproduce the live signal`), { code: 'export_not_faithful' });
    out.push(c);
  }
  return out;
}

const T = '2026-12-10T12:00:00.000Z';
const ago = (ms) => new Date(Date.parse(T) - ms).toISOString();
const ev = (over = {}) => ({ checkoutId: 'CHK-EDGE', ts: T, accountId: 'BYR-EDGEAAAA', amount: 50, card: { fingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001' }, cardInfo: { type: 'credit', country: 'US' }, deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), billing: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, shipping: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, account: { createdAt: ago(40 * 86400e3) }, network: { ipCountry: 'US', networkType: 'residential' }, items: { resaleClass: 'low' }, ...over });
const row = (over = {}) => ({ ts: ago(60e3), accountId: 'BYR-EDGEAAAA', cardFingerprint: 'cfp_' + 'a'.repeat(32), deviceKey: 'dvk_' + 'a'.repeat(32), amount: 20, issuer: { ts: ago(50e3), decision: 'approved', responseCode: '00', threeDS: 'frictionless' }, ...over });
const inp = (over = {}) => ({ byCard: [], byDevice: [], byIp: [], byBin: [], byShipping: [], byAccount: [], linkage: null, ...over });
const cfp = (c) => 'cfp_' + c.repeat(32);
const dvk = (c) => 'dvk_' + c.repeat(32);
const DAY = 86400e3;
/** A history row `msAgo` before the checkout whose issuer result lands 10 s after it (still before the checkout). */
const at = (msAgo, over = {}, issuer = {}) => row({ ts: ago(msAgo), ...over, issuer: { ts: ago(msAgo - 10e3), decision: 'approved', responseCode: '00', threeDS: 'frictionless', ...issuer } });

/** Hand-made edge cases (one per branch the replay may not reach). */
export const EDGE_CASES = Object.freeze([
  ['no_keys', ev({ card: { fingerprint: null, bin: null }, deviceKey: null, ipKey: null, shipping: { hash: null, country: 'US' }, account: { createdAt: null } }), inp()],
  ['cross_border_prepaid_tor', ev({ shipping: { hash: 'adr_' + 'b'.repeat(32), country: 'DE' }, cardInfo: { type: 'prepaid', country: 'GB' }, network: { ipCountry: 'US', networkType: 'tor' } }), inp({ linkage: { linked: true } })],
  ['same_country_mismatch', ev({ shipping: { hash: 'adr_' + 'c'.repeat(32), country: 'US' } }), inp({ linkage: { linked: false } })],
  ['window_edges', ev(), inp({ byDevice: [row({ ts: ago(86400e3), cardFingerprint: cfp('b') }), row({ ts: T, cardFingerprint: cfp('c') })] })],
  ['issuer_after_checkout_ignored', ev(), inp({ byCard: [row({ issuer: { ts: T, decision: 'declined', responseCode: '14', threeDS: 'challenge_failed' } })] })],
  ['small_amount_boundary', ev({ amount: 5 }), inp({ byBin: [row({ amount: 5 }), row({ amount: 5.01 })], byDevice: [row({ amount: 4.99 })] })],
  ['baseline_three_priors_even', ev({ amount: 300 }), inp({ byAccount: [row({ amount: 10 }), row({ amount: 30 }), row({ amount: 20 }), row({ amount: 40 })] })],
  // odd prior count (median = middle value) with a declined prior excluded: 90 / 20 = 4.5, strictly inside the 2..6 ramp
  ['baseline_odd_mid_ramp', ev({ amount: 90 }), inp({ byAccount: [row({ amount: 10 }), row({ amount: 30 }), row({ amount: 20 }), row({ amount: 1, issuer: { ts: ago(50e3), decision: 'declined', responseCode: '05', threeDS: 'frictionless' } })] })],
  ['baseline_two_priors_null', ev({ amount: 300 }), inp({ byAccount: [row({ amount: 10 }), row({ amount: 30 })] })],
  ['created_after_ts_age_zero', ev({ account: { createdAt: ago(-3600e3) } }), inp()],
  ['fraud_declines_and_3ds', ev(), inp({ byCard: [row({ issuer: { ts: ago(50e3), decision: 'declined', responseCode: 'N7', threeDS: 'abandoned' } }), row({ issuer: { ts: ago(40e3), decision: 'declined', responseCode: '51', threeDS: 'challenge_failed' } })], byDevice: [row({ issuer: { ts: ago(30e3), decision: 'declined', responseCode: '54', threeDS: 'not_attempted' } })] })],
  ['unknown_lookup_values', ev({ cardInfo: { type: 'charge', country: null }, network: { ipCountry: null, networkType: 'satellite' }, items: { resaleClass: 'unknown' } }), inp()],
  ['shared_shipping_fan_in', ev(), inp({ byShipping: [row({ accountId: 'BYR-EDGEBBBB' }), row({ accountId: 'BYR-EDGECCCC' }), row({ accountId: 'BYR-EDGEDDDD' })] })],
  // Boundaries a saturated ramp would hide (each signal strictly inside its ramp, so an off-by-one port changes it):
  // the window start is inclusive (h24 device row at exactly -24 h counts, -24 h - 1 ms does not; h1 card rows at exactly -1 h count)
  ['window_start_inclusive_mid_ramp', ev(), inp({
    byCard: [row({ ts: ago(3600e3) }), row({ ts: ago(3600e3) }), row({ ts: ago(3600e3 + 1) })],
    byDevice: [row({ ts: ago(86400e3), cardFingerprint: cfp('b') }), row({ ts: ago(86400e3 + 1), cardFingerprint: cfp('e') }), row({ cardFingerprint: cfp('c') }), row({ cardFingerprint: cfp('d') })]
  })],
  // distinct ignores '' and null: {b, c} + own card = 3 of 2..8
  ['distinct_ignores_empty_and_null', ev(), inp({ byDevice: [row({ cardFingerprint: '' }), row({ cardFingerprint: null }), row({ cardFingerprint: cfp('b') }), row({ cardFingerprint: cfp('c') })] })],
  // even prior count: median (20 + 30) / 2 = 25, 100 / 25 = 4, strictly inside the 2..6 ramp
  ['baseline_even_mid_ramp', ev({ amount: 100 }), inp({ byAccount: [row({ amount: 10 }), row({ amount: 30 }), row({ amount: 20 }), row({ amount: 40 })] })],
  // Fix round 1 (review I1): boundaries and window keys, each signal strictly inside its ramp so the wrong port changes it.
  // amount <= smallAmount (not <): bin_small_m15 raw 3 (2 x 5.00 + own 5.00) = 1/13; small_device_h1 raw 3 (4.99, 5.00 + own) = 1/6
  ['small_amount_le_mid_ramp', ev({ amount: 5 }), inp({ byBin: [row({ amount: 5 }), row({ amount: 5 }), row({ amount: 5.01 })], byDevice: [row({ amount: 4.99 }), row({ amount: 5 })] })],
  // three_ds_failed_card_d7: failed 3-D Secure at -3 d counts, at -8 d does not: raw 1 = 0.5 (h24 window gives 0, d30 gives 1)
  ['three_ds_window_d7', ev(), inp({ byCard: [at(3 * DAY, {}, { threeDS: 'challenge_failed' }), at(8 * DAY, {}, { threeDS: 'abandoned' })] })],
  // ship_accounts_d30: other accounts at -3 d, -20 d, -40 d: d30 gives {own, B, C} = 3 -> 2/3 (d7 gives 1/3, d90 gives 1)
  ['shipping_window_d30', ev(), inp({ byShipping: [at(3 * DAY, { accountId: 'BYR-EDGEBBBB' }), at(20 * DAY, { accountId: 'BYR-EDGECCCC' }), at(40 * DAY, { accountId: 'BYR-EDGEDDDD' })] })],
  // account_history_d90 / amount_vs_baseline: approved priors at -3, -20, -60 and -100 d: d90 gives 3 -> 0.4 (d30: 2 -> 0.6) and
  // median 20, 70 / 20 = 3.5 -> 0.375 (d30: 2 priors -> null; a 180 d window: 4 priors, median 25 -> 0.2)
  ['account_window_d90', ev({ amount: 70 }), inp({ byAccount: [at(3 * DAY, { amount: 10 }), at(20 * DAY, { amount: 20 }), at(60 * DAY, { amount: 30 }), at(100 * DAY, { amount: 40 })] })],
  // account_age_days floors: created 10.75 d before -> 10 -> 1 - 9/29 (rounding gives 11 -> 1 - 10/29)
  ['account_age_fraction_floor', ev({ account: { createdAt: ago(10.75 * DAY) } }), inp()],
  // A3: every distinct-count / small-amount velocity strictly inside its ramp (0 < signal < 1), so a wrong ramp end is visible:
  // card_devices_d7 3 of 1..4, device_cards_h24 4 of 2..8, ip_cards_h1 5 of 2..10, bin_small_m15 6 of 2..15, small_device_h1 4 of 2..8
  ['velocity_fanout_mid_ramp', ev({ amount: 1 }), inp({
    byCard: [row({ deviceKey: dvk('b'), amount: 1 }), row({ deviceKey: dvk('c'), amount: 1 })],
    byDevice: ['b', 'c', 'd'].map(c => row({ cardFingerprint: cfp(c), amount: 1 })),
    byIp: ['b', 'c', 'd', 'e'].map(c => row({ cardFingerprint: cfp(c), amount: 1 })),
    byBin: ['b', 'c', 'd', 'e', 'f'].map(c => row({ cardFingerprint: cfp(c), amount: 1 }))
  })]
].map(([id, event, inputs]) => Object.freeze({ id, event, inputs })));

/** An edge case goes through the same export views as the replay cases (the fixture rows carry only ROW_KEYS + issuer). */
export function edgeCase(c) {
  const event = exportEvent(c.event);
  const inputs = exportInputs(c.inputs);
  const out = caseOf(`edge-${c.id}`, `edge:${c.id}`, event, inputs);
  if (!isDeepStrictEqual(out.signal, computeFeatures(c.event, c.inputs).signal)) throw Object.assign(new Error(`edge case ${c.id}: the export views change the signal`), { code: 'export_not_faithful' });
  return out;
}

export async function writeParityFixture(file = FIXTURE_PATH, opts = {}) {
  const perPattern = opts.perPattern ?? 20;
  const benign = opts.benign ?? 60;
  const cases = [...(await buildParityCases({ seed: PAY_PARITY_SEED, perPattern, benign })), ...EDGE_CASES.map(c => edgeCase(c))];
  const doc = { featuresVersion: FEATURES_VERSION, featureIds: [...MODEL_FEATURE_IDS], seed: PAY_PARITY_SEED, perPattern, benign, cases };
  writeFileSync(file, JSON.stringify(doc, null, 1) + '\n');
  return doc;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  writeParityFixture().then(d => console.log(`wrote ${d.cases.length} cases`)).catch(err => { console.error(err.code || err.message); process.exit(1); });
}
