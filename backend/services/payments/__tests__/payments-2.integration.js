// backend/services/payments/__tests__/payments-2.integration.js
// Payments P2 on the production stack (plan P2 Task 12a): ingestion + prevention through REAL Postgres and Kafka with the
// LIVE policy registry read-only (every TS-PAY row must exist in shadow) and READ-ONLY SafetyControls; would-have records
// only; liability settled from the issuer results; nothing written outside pay_actions / pay_holds by prevention; no WS
// leak; no policy, containment or control change; cleanup to zero rows. Free by default; PAYMENTS_IT_REVIEW=1 adds at most
// 3 paid grey reviews under a private in-memory $0.10 budget (controller only, 12b).
/**
 * Prerequisites (12b): all Docker services up, DB_BACKEND=postgres, STREAMING_BACKEND=kafka, migrations 026 + 027 applied,
 * the gateway booted once on this branch (it registers the four TS-PAY-* rows in shadow) and then STOPPED. The suite runs its
 * own consumer group (payments-ingestion-it2-<tag>) under a TEST-ONLY hash key, so its hashes never collide with live ones.
 * The policy registry and the safety controls are loaded through read-only stores (any write throws), so the suite can never
 * change a policy or a control, even by mistake; getAudit is null, so no audit entry is written either.
 * Paid case (PAYMENTS_IT_REVIEW=1): the reviewer factory's late reconcile is fixed at 30 s (REVIEW_LATE_RECONCILE_MS, not
 * a factory option), so one review takes up to 60 s (timeout) + 30 s; the waits below account for 3 of them. The afterAll
 * safety-net cleanup also runs when only the paid case is selected (-t "paid").
 * This file reads ground truth nowhere; it sits under __tests__/ (outside the label wall in any case).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';   // bootstrap.js:47, policy-registry.js:432
import { SafetyControls, createDbControlsStore } from '../../../agents/core/safety/controls.js';          // bootstrap.js:48
import { SafetyBudget } from '../../../agents/core/safety/budget.js';
import { createKeyedHasher, KEYED_HASH_RE } from '../../../agents/core/payment-risk/hashing.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { liabilityOf, centsOf, usdOf, selectActions, canonicalInstant, expiresAtOf, HOLD_KINDS, AGENT_VERDICTS } from '../../../agents/core/payment-risk/actions.js';
import { PRIVATE_EVENT_FIELDS } from '../../../agents/core/private-agent-view.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { PAYMENTS_TABLES, PREVENTION_TABLES } from '../tables.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsPrevention } from '../prevention.js';
import { createPaymentsReviewer, REVIEW_DEFAULTS } from '../review.js';
import { ACTIONS_CONFIG } from '../actions-config.js';
import { PAYMENTS_POLICY_IDS, POLICY_BY_ACTION } from '../policies/payments-pack.js';
import { CheckoutStore, ScoreStore } from '../stores.js';
import { CHECKOUT_TOPIC, AGENT_REVIEW_VERSION, REVIEW_AGENT_ID, RISK_EVENT_TYPE } from '../constants.js';
import { planRun } from '../simulator/plan.js';
import { selectMerchants, writeRun } from '../simulator/runner.js';
import { resolveAtoLinkedIps } from '../simulator/ato-linkage-source.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { assertGatewayStopped } from './helpers/gateway-guard.js';
import { simRunIdFor } from '../simulator/ids.js';
import { snapshotSafety, countTables, stripProductionEvidence } from '../../ato/__tests__/helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = Number(process.env.PAYMENTS_IT_SEED ?? 1626);   // 0-9999 (run ids stay under 13 digits in a row); a seed no kept run uses
if (!Number.isInteger(SEED) || SEED < 0 || SEED > 9999) throw new Error('PAYMENTS_IT_SEED must be an integer 0-9999');
const ANCHOR_MS = Math.floor(Date.now() / 60000) * 60000;
const RUN_ID = simRunIdFor(SEED, ANCHOR_MS);   // the CLI's run id format
const PAID = process.env.PAYMENTS_IT_REVIEW === '1';
const PAID_CAP_USD = 0.1;
const PAID_MAX_REVIEWS = 3;
/** Declared bound on one review's overshoot past the cap (the last review starts with <= cap - reserve spent and is charged
 *  its tracked cost afterwards). ATO-2 measured <= $0.02 per review; plan P2 ruling 23 estimates $0.01-0.03. */
const ONE_REVIEW_OVERSHOOT_USD = 0.1;
const PAY_IDS = Object.values(PAYMENTS_POLICY_IDS);
const BINS = JSON.parse(readFileSync(new URL('../config/synthetic-bins.json', import.meta.url), 'utf8')).bins.map(b => b.bin);
const BIN_LEAK = new RegExp(`(?<![\\d.])(${BINS.join('|')})(?![\\d.])`);
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const IDENTITY_RE = /BYR-|SLR-|ctok_|cfp_|dvk_|ipk_|adr_/;
const GROUP = `payments-ingestion-it2-${tag}`;
const PROBE_TYPE = `payments-it2:probe-${tag}`;
const TEST_SECRET = randomBytes(32).toString('hex');
const OTHER_TABLES = ['sellers', 'payments', 'buyer_checks', 'transactions', 'cases', 'seller_risk_profiles', 'auth_events', 'ato_actions'];
const FALLBACK_CODES = ['registry_unavailable', 'registry_unreadable', 'policy_not_registered', 'unknown_mode'];
const BUS_EVENT_KEYS = new Set(['mode', ...Object.keys(PRIVATE_EVENT_FIELDS), 'timestamp']);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const bus = [];
let streaming, ing, prevention, reviewer = null, registry, controls, plan, before, countsBefore, riskBefore, unsubscribe, cleaned = false;

/** Read-only views of the live stores (ato-2.integration.js:76-83): any write attempt throws and fails the run loudly. */
const readOnlyPolicies = () => {
  const live = createDbPolicyStore(getDbOps);
  return { loadAll: live.loadAll, load: live.load, save: async () => { throw new Error('read-only policy store (payments-2 integration never writes policies)'); } };
};
const readOnlyControls = () => {
  const live = createDbControlsStore(getDbOps);
  return { load: live.load, save: async () => { throw new Error('read-only controls store (payments-2 integration never writes controls)'); } };
};

async function waitReady(ingestion, ms = 45000) {
  const end = Date.now() + ms;
  for (const { group } of ingestion.groups) {
    for (;;) {
      if (Date.now() > end) throw new Error(`consumer group ${GROUP} did not become Stable`);
      const consumer = group._kafkaConsumer;
      if (consumer) { try { const g = await consumer.describeGroup(); if (g?.state === 'Stable' && g.members?.length) break; } catch { /* forming */ } }
      await sleep(500);
    }
  }
  await sleep(2000);
}

/** Paid only: the reviewer is idle (nothing queued, nothing in flight incl. the 30 s late reconcile), bounded. */
async function waitReviewerIdle(ms) {
  if (!reviewer) return true;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = reviewer.status();
    if (r.queued === 0 && r.inFlight === 0) return true;
    await sleep(1000);
  }
  return false;
}

const runCheckouts = async () => (await new CheckoutStore({ getDb: getDbOps }).listByRun(RUN_ID)).filter(c => c.ts);
const runScores = () => new ScoreStore({ getDb: getDbOps }).listByRun(RUN_ID);
const runActions = () => queryAllByRun(db(), 'pay_actions', RUN_ID);
const runHolds = () => queryAllByRun(db(), 'pay_holds', RUN_ID);
const countBy = (rows, key) => rows.reduce((m, r) => { const k = key(r); m[k] = (m[k] || 0) + 1; return m; }, {});
const checkoutEvents = () => plan.events.filter(e => e.topic === CHECKOUT_TOPIC);

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('payments-2.integration requires DB_BACKEND=postgres');
  for (const t of Object.keys(PAYMENTS_TABLES)) await db().count(t);     // throws if 026 is missing
  for (const t of Object.keys(PREVENTION_TABLES)) await db().count(t);   // throws if 027 is missing
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  riskBefore = await db().count('risk_events');
  registry = new PolicyRegistry({ store: readOnlyPolicies() });
  await registry.init();
  for (const id of PAY_IDS) if (registry.get(id)?.mode !== 'shadow') throw new Error(`${id} must exist in shadow: boot the gateway once on this branch first (it registers PAYMENTS_PACK), then stop it`);
  controls = new SafetyControls({ store: readOnlyControls() });
  await controls.init();

  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('payments-2.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  await assertGatewayStopped({ streaming, suite: 'payments-2.integration' });   // P3 final review I1: fail fast, before anything is produced
  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });
  getEventBus().publish(PROBE_TYPE, { probe: tag });   // proves the subscription sees events (the leak checks are not vacuous)

  if (PAID) {
    reviewer = createPaymentsReviewer({
      env: { PAYMENTS_AGENT_REVIEW: 'true', PAYMENTS_REVIEW_MAX_PER_RUN: String(PAID_MAX_REVIEWS), PAYMENTS_REVIEW_MAX_PER_HOUR: String(PAID_MAX_REVIEWS), PAYMENTS_REVIEW_DAILY_BUDGET_USD: String(PAID_CAP_USD) },
      getDb: getDbOps, redisProvider: () => null, log: (m) => console.warn(m)
    });
    // private, in-memory (no Redis): never touches the shared safety:spend:payments_review partition
    reviewer.budget = new SafetyBudget({ dailyCapUsd: PAID_CAP_USD, redisProvider: () => null, keyPrefix: 'safety:spend:payments_review_it', defaultCapUsd: PAID_CAP_USD });
  }
  ing = createPaymentsIngestion({ getDb: getDbOps, secret: TEST_SECRET, groupId: GROUP, log: (m) => console.warn(m) });
  prevention = createPaymentsPrevention({ getDb: getDbOps, getRegistry: () => registry, getControls: () => controls, getAudit: () => null, reviewer, log: (m) => console.warn(m) });
  ing.setPrevention(prevention);   // before start (A6), as boot.js does
  await ing.start({ streaming });
  prevention.start();
  await waitReady(ing);

  const merchants = await selectMerchants({ getDb: getDbOps, count: 5, seed: SEED });
  const atoLinked = await resolveAtoLinkedIps({ getDb: getDbOps, nowMs: ANCHOR_MS });
  plan = planRun({ runId: RUN_ID, seed: SEED, hasher: createKeyedHasher(TEST_SECRET), merchants, buyers: 60, anchorMs: ANCHOR_MS, minutes: 30, historyDays: 3, atoLinked });
  await writeRun({ plan, getDb: getDbOps, produce: (topic, key, value) => streaming.produce(topic, key, value) });
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    const rows = await runCheckouts();
    if (rows.length >= plan.counts.checkouts && rows.every(r => r.issuer)) break;
    await sleep(2000);
  }
  // every admitted pass (ingestion waits for admission only, final fix I1), its follow-ups and every queued decision and
  // settle land before the assertions (each item is itself bounded by the executor timeout)
  if ((await prevention.drain({ timeoutMs: 60000 })) !== 'drained') console.warn('[payments-2] prevention drain timed out');
  if (PAID && !(await waitReviewerIdle(300000))) console.warn('[payments-2] reviewer still busy after 300 s');
  await prevention.drain({ timeoutMs: 30000 });   // pass 2 after an agent raise
  await sleep(1000);
}, 600000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[payments-2] ${what} failed: ${err?.code || err?.message}`);
  try { await ing?.stop(); } catch (err) { warn('ingestion stop')(err); }
  try { await prevention?.stop({ timeoutMs: PAID ? 130000 : 5000 }); } catch (err) { warn('prevention stop')(err); }
  // safety net (also under -t "paid"): the cleanup case deletes and asserts; this only acts when it did not run
  if (!cleaned) {
    try {
      await sleep(1000);
      const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
      if (Object.values(left).some(n => n > 0)) { await cleanupRun({ getDb: getDbOps, runId: RUN_ID }); console.warn(`[payments-2] safety-net cleanup of ${RUN_ID}`); }
    } catch (err) { warn('safety-net cleanup')(err); }
  }
  unsubscribe?.();
}, 200000);

describe('Payments P2 on the production stack (TS-PAY-* shadow, read-only registry and controls)', () => {
  it('setup: every checkout scored and merged with its issuer result; prevention ran on every checkout, the breaker skipped none', async () => {
    const rows = await runCheckouts();
    expect(plan.counts.checkouts).toBeGreaterThan(0);
    expect(rows.length).toBe(plan.counts.checkouts);
    expect(rows.every(r => r.issuer)).toBe(true);
    expect((await runScores()).length).toBe(plan.counts.checkouts);
    const s = ing.status();
    const p = prevention.status();
    console.log(`[payments-2] ${RUN_ID}: ingested ${s.ingested}, issuer ${s.issuerIngested}+${s.issuerPending} pending-first, rejected ${s.rejected}, preventionTimeouts ${s.preventionTimeouts}, preventionFailed ${s.preventionFailed}, patterns ${plan.patterns.join(',')}, skipped ${JSON.stringify(plan.skipped)}`);
    console.log(`[payments-2] prevention ${JSON.stringify({ ...p, review: undefined })}`);
    expect(s).toMatchObject({ rejected: 0, failed: 0, preventionFailed: 0 });
    expect(p.checkouts).toBe(plan.counts.checkouts);   // pass 1 was offered every scored checkout
    // the circuit breaker must not have skipped anything in this run (a skipped checkout has no pass-1 record)
    expect(p).toMatchObject({ skippedBreaker: 0, skippedQueueFull: 0, issuersSkipped: 0, breakerTrips: 0, failed: 0, holdFailed: 0, queueDepth: 0, inFlight: 0, passFailed: 0 });
    expect(p.decided).toBeGreaterThan(0);
    console.log(`[payments-2] prevention step latency ${JSON.stringify(p.stepLatencyMs)} ms, scoring latency ${JSON.stringify(s.latencyMs)} ms`);
  });

  it('would-have only: every pay_actions / pay_holds row of the run is a shadow would-have record', async () => {
    const actions = await runActions();
    const holds = await runHolds();
    expect(actions.length).toBeGreaterThan(0);
    const ksOn = prevention.executor.killSwitchOn();
    for (const a of actions) {
      expect(a).toMatchObject({ outcome: 'would_have', mode: 'shadow', wouldHave: true, preventionState: null, runId: RUN_ID, simulated: true, currency: 'USD', actionsVersion: ACTIONS_CONFIG.version });
      expect(PAY_IDS).toContain(a.policyId);
      expect(a.policyVersion).toBe(registry.get(a.policyId).version);
      expect(PAID ? ['deterministic', 'agent_raise'] : ['deterministic']).toContain(a.basis);
      expect(a.actionId).toMatch(/^PAC-[a-z]{20}$/i);
      for (const code of FALLBACK_CODES) expect(a.reasonCodes).not.toContain(code);
      if (!ksOn) expect(a.reasonCodes).not.toContain('kill_switch');
    }
    // 12a non-vacuity: card testing / BIN attacks drive the velocity triggers, so a plan with checkouts of either pattern
    // must have fired at least one would-have hold before the hold checks below mean anything
    const velocityPatterns = plan.labels.filter(l => ['bin_attack', 'card_testing'].includes(l.pattern) && l.checkoutIds.length > 0).map(l => l.pattern);
    if (velocityPatterns.length) expect(holds.length, `holds for ${[...new Set(velocityPatterns)].join(',')}`).toBeGreaterThan(0);
    else console.log(`[payments-2] no would-have hold expected: the plan has no bin_attack / card_testing checkouts (patterns ${plan.patterns.join(',')}, skipped ${JSON.stringify(plan.skipped)})`);
    for (const h of holds) {
      expect(h).toMatchObject({ outcome: 'would_have', policyId: PAYMENTS_POLICY_IDS.VELOCITY_HOLD, runId: RUN_ID, simulated: true });
      expect(HOLD_KINDS).toContain(h.kind);
      expect(h.holdId).toMatch(/^PHD-[a-z]{20}$/i);
      expect(h.expiresAt).toBe(expiresAtOf(h.heldAt, h.ttlMinutes));   // time-boxed by event time
      const owner = actions.find(a => a.actionId === h.actionId);
      expect(owner?.holds.some(x => x.holdId === h.holdId)).toBe(true);
    }
    // every band rule of the active rules file fired where it should (non-vacuous: real decisions on real scores)
    const scores = new Map((await runScores()).map(s => [s.checkoutId, s]));
    const checkouts = new Map((await runCheckouts()).map(c => [c.checkoutId, c]));
    const byCheckout = countBy(actions, a => `${a.checkoutId}|${a.policyId}`);
    let expected = 0;
    for (const [id, s] of scores) {
      const c = checkouts.get(id);
      for (const item of selectActions({ band: s.band, amount: c.amount, raw: null }, ACTIONS_CONFIG)) {
        expected++;
        const pid = POLICY_BY_ACTION[item.action];
        expect(byCheckout[`${id}|${pid}`], `${id} ${pid}`).toBe(1);
      }
    }
    expect(expected).toBeGreaterThan(0);
    for (const a of actions.filter(x => x.action !== 'velocity_hold')) {
      const s = scores.get(a.checkoutId);
      const band = a.basis === 'agent_raise' ? s.agent?.band : s.band;
      if (a.basis === 'agent_raise') expect(s.agent).toMatchObject({ raised: true, band: 'high' });
      expect(a.band).toBe(band);
      expect(a.deterministicBand).toBe(s.band);
      expect(selectActions({ band, amount: checkouts.get(a.checkoutId).amount, raw: null }, ACTIONS_CONFIG).map(x => x.action)).toContain(a.action);
    }
    for (const a of actions.filter(x => x.action === 'velocity_hold')) {
      expect(a.basis).toBe('deterministic');   // velocity triggers and hold matches are pass-1 only
      expect(a.reasonCodes.some(c => /^trigger_|^held_target_/.test(c))).toBe(true);
    }
    console.log(`[payments-2] actions by policy ${JSON.stringify(countBy(actions, a => a.policyId))}, holds by kind ${JSON.stringify(countBy(holds, h => h.kind))}, by basis ${JSON.stringify(countBy(actions, a => a.basis))}, scores by band ${JSON.stringify(countBy([...scores.values()], s => s.band))}`);
  });

  it('one row per (checkout, policy): re-produced checkout events and a direct re-decision add no row', async () => {
    const actionsBefore = await runActions();
    expect(actionsBefore.length).toBeGreaterThan(0);
    const pairs = actionsBefore.map(a => `${a.checkoutId}|${a.policyId}`);
    expect(new Set(pairs).size).toBe(pairs.length);
    expect(new Set(actionsBefore.map(a => a.actionId)).size).toBe(actionsBefore.length);

    const offered = prevention.status().checkouts;
    const dupBefore = ing.status().duplicates;
    const replay = checkoutEvents().slice(0, 10);
    expect(replay.length).toBe(10);
    for (const e of replay) await streaming.produce(e.topic, e.key, e.value);
    const end = Date.now() + 60000;
    while (ing.status().duplicates < dupBefore + replay.length && Date.now() < end) await sleep(1000);
    expect(ing.status().duplicates).toBeGreaterThanOrEqual(dupBefore + replay.length);
    await prevention.drain({ timeoutMs: 30000 });
    expect(prevention.status().checkouts).toBe(offered);   // a redelivered checkout never reaches pass 1 again

    // first decision wins on real Postgres: re-deciding a decided checkout (band rules only) writes nothing
    const scores = new Map((await runScores()).map(s => [s.checkoutId, s]));
    const target = (await runCheckouts()).find(c => selectActions({ band: scores.get(c.checkoutId).band, amount: c.amount, raw: null }, ACTIONS_CONFIG).length > 0);
    expect(target).toBeTruthy();
    const score = scores.get(target.checkoutId);
    const dedupedBefore = prevention.executor.status().deduped;
    const again = await prevention.executor.decide({ checkout: { ...target, ts: canonicalInstant(target.ts) }, score, band: score.band, basis: 'agent_raise', raw: null });
    expect(again).toEqual([]);
    expect(prevention.executor.status().deduped).toBeGreaterThan(dedupedBefore);

    const actionsAfter = await runActions();
    expect(actionsAfter.length).toBe(actionsBefore.length);
    const byId = new Map(actionsBefore.map(a => [a.actionId, a]));
    for (const a of actionsAfter.filter(x => x.checkoutId === target.checkoutId)) expect(a).toEqual(byId.get(a.actionId));
  });

  it('liability and money: settled from the stored issuer result, carrier recomputed, amount at risk = the checkout amount', async () => {
    const actions = await runActions();
    expect(actions.length).toBeGreaterThan(0);
    const checkouts = new Map((await runCheckouts()).map(c => [c.checkoutId, c]));
    let pendingNoIssuer = 0;
    for (const a of actions) {
      const c = checkouts.get(a.checkoutId);
      expect(c, `checkout of ${a.actionId}`).toBeTruthy();
      if (!c.issuer) { pendingNoIssuer++; expect(a.liability.carrier).toBe('pending'); continue; }
      const want = liabilityOf(c.issuer);
      expect(a.liability.carrier).not.toBe('pending');
      expect(a.liability.carrier).toBe(want.carrier);
      expect(a.liability.basis).toBe(want.basis);
      expect(a.liability.issuerEventId).toBe(c.issuer.eventId);
      expect(typeof a.liability.settledAt).toBe('string');
      const cents = centsOf(c.amount);
      expect(cents).toBeGreaterThan(0);
      expect(a.amountAtRisk).toBe(usdOf(cents));
      expect(Math.round(a.amountAtRisk * 100)).toBe(cents);
      expect(a.amountAtRisk).toBeGreaterThan(0);
    }
    console.log(`[payments-2] liability by carrier ${JSON.stringify(countBy(actions, a => a.liability.carrier))}, pending without issuer ${pendingNoIssuer}, amount at risk USD ${usdOf(actions.reduce((n, a) => n + centsOf(a.amountAtRisk), 0))}, liabilitySettled ${prevention.status().liabilitySettled}, conflicts ${prevention.status().liabilityConflicts}`);
    expect(pendingNoIssuer).toBe(0);   // setup waited for every issuer merge
  });

  it('payments tables only: production counts unchanged, risk events are P1 CHECKOUT_SCORED rows only, no derived state on P1 rows', async () => {
    const counts = await countTables(db(), OTHER_TABLES);
    if (PAID) {   // agent telemetry residue (ACTIVE_LEARNING cases) is a known limit of paid reviews; everything else exact
      console.log(`[payments-2] cases ${countsBefore.cases} -> ${counts.cases}`);
      expect(counts.cases).toBeGreaterThanOrEqual(countsBefore.cases);
      expect({ ...counts, cases: 0 }).toEqual({ ...countsBefore, cases: 0 });
    } else {
      expect(counts).toEqual(countsBefore);
    }
    const scores = await runScores();
    const events = await queryAllByRun(db(), 'risk_events', RUN_ID);
    expect(events.length).toBeGreaterThan(0);
    for (const r of events) {
      expect(r).toMatchObject({ domain: 'payments', eventType: RISK_EVENT_TYPE, simulated: true });
      expect(['high', 'critical']).toContain(r.metadata.band);
    }
    // one per deterministic high/critical checkout: an agent raise (grey -> high) writes none
    expect(events.length).toBe(scores.filter(s => s.band === 'high' || s.band === 'critical').length);
    expect((await db().count('risk_events')) - riskBefore).toBe(events.length);
    for (const c of await new CheckoutStore({ getDb: getDbOps }).listByRun(RUN_ID)) {
      expect(Object.keys(c)).not.toContain('preventionState');
      expect(Object.keys(c)).not.toContain('actions');
    }
    // A5: no TOP-LEVEL raw / signal key; per-factor raw values in factors[] are P1's stored explanation
    for (const s of scores) {
      expect(Object.keys(s)).not.toContain('raw');
      expect(Object.keys(s)).not.toContain('signal');
      if (!PAID) expect(Object.keys(s)).not.toContain('agent');
    }
  });

  it('no identity at rest in P2 rows: codes and the checkout id only; hold targets are keyed hashes or a BIN', async () => {
    const actions = await runActions();
    const holds = await runHolds();
    expect(actions.length).toBeGreaterThan(0);
    const json = JSON.stringify(actions);
    expect(json).not.toMatch(IDENTITY_RE);
    expect(json).not.toMatch(BIN_LEAK);
    expect(IPV4.test(json)).toBe(false);
    for (const r of [...actions, ...holds]) expect(findPanLike(r)).toBeNull();
    for (const c of (await runCheckouts()).slice(0, 200)) {
      for (const v of [c.buyerId, c.merchantId, c.cardToken, c.cardFingerprint, c.deviceKey, c.ipKey, c.billingHash, c.shippingHash]) if (v) expect(json).not.toContain(v);
    }
    for (const a of actions) {
      for (const k of ['buyerId', 'merchantId', 'sellerId', 'cardToken', 'cardFingerprint', 'bin', 'last4', 'deviceKey', 'ipKey', 'raw', 'factors']) expect(Object.keys(a)).not.toContain(k);
    }
    for (const h of holds) {
      if (h.kind === 'bin') expect(h.targetRef).toMatch(/^99\d{4}$/);
      else {
        expect(h.targetRef).toMatch(KEYED_HASH_RE);
        expect(h.targetRef.startsWith(h.kind === 'card' ? 'cfp_' : 'dvk_')).toBe(true);
      }
      const rest = JSON.stringify({ ...h, targetRef: undefined });
      expect(rest).not.toMatch(IDENTITY_RE);
    }
  });

  it('nothing of the run reached the WebSocket bus', async () => {
    expect(bus.some(e => e.type === PROBE_TYPE)).toBe(true);
    const json = JSON.stringify(bus.filter(e => e.type !== PROBE_TYPE));
    const actions = await runActions();
    const holds = await runHolds();
    expect(actions.length).toBeGreaterThan(0);
    expect(json).not.toMatch(/PAC-|PHD-/);
    for (const a of actions) expect(json).not.toContain(a.actionId);
    for (const h of holds) { expect(json).not.toContain(h.holdId); if (h.kind !== 'bin') expect(json).not.toContain(h.targetRef); }   // a 6-digit BIN can occur inside unrelated hex ids
    expect(json).not.toContain(RUN_ID);
    expect(json).not.toContain('"domain":"payments"');
    expect(json).not.toMatch(/payments[.:](checkout|issuer|disputes)/);
    for (const e of checkoutEvents()) { expect(json).not.toContain(e.value.checkoutId); expect(json).not.toContain(e.value.buyerId); }
  });

  it('safety state unchanged: the four TS-PAY rows stay shadow; policies, modes, manifests and controls identical', async () => {
    for (const id of PAY_IDS) expect(JSON.parse(before.policies[id]).mode).toBe('shadow');
    const now = await snapshotSafety(db());
    expect(stripProductionEvidence(now.policies)).toEqual(stripProductionEvidence(before.policies));   // the stopped gateway runs no demoter
    expect(now.modes).toBe(before.modes);
    expect(now.manifests).toBe(before.manifests);
    expect(now.controls).toBe(before.controls);
  });

  it.skipIf(!PAID)('paid: at most 3 capped grey reviews; agent result stored versioned beside the score; raise-only; private bus events', async () => {
    await waitReviewerIdle(240000);
    await prevention.stop({ timeoutMs: 130000 });   // A16: pending reviews, their late reconcile and pass 2 settle first
    const r = reviewer.status();
    console.log(`[payments-2] reviews done ${r.done} skipped ${r.skipped} charged ${r.chargedUsd} reserved ${r.reservedUsd} skippedBy ${JSON.stringify(r.skippedBy)} caps ${JSON.stringify(r.caps)}`);
    expect(r.caps).toMatchObject({ maxPerRun: PAID_MAX_REVIEWS, maxPerHour: PAID_MAX_REVIEWS, dailyBudgetUsd: PAID_CAP_USD });
    expect(r.done + r.skipped).toBeGreaterThanOrEqual(1);
    expect(r.done).toBeLessThanOrEqual(PAID_MAX_REVIEWS);
    expect(r.reservedUsd).toBeLessThanOrEqual(PAID_MAX_REVIEWS * REVIEW_DEFAULTS.reserveUsd + 1e-9);
    expect(r.chargedUsd).toBeGreaterThanOrEqual(r.reservedUsd);
    expect(r.chargedUsd).toBeLessThanOrEqual(PAID_CAP_USD + ONE_REVIEW_OVERSHOOT_USD);
    expect(await reviewer.budget.spentToday()).toBeCloseTo(r.chargedUsd, 6);   // the private partition carried every charge

    const scores = await runScores();
    const grey = scores.filter(s => s.band === 'grey');
    expect(grey.length).toBeGreaterThan(0);
    const withAgent = scores.filter(s => s.agent);
    // timing-safe (12a): every stored agent result belongs to a grey checkout, and done + skipped accounts for every review
    // pass 1 enqueued (a result whose write had not landed yet, or found its row gone, never breaks the count)
    expect(withAgent.length).toBeGreaterThan(0);
    expect(withAgent.length).toBeLessThanOrEqual(grey.length);
    expect(r.done + r.skipped).toBe(prevention.status().reviewsQueued);
    for (const s of withAgent) {
      expect(s.band).toBe('grey');
      // escalated / overriddenBy: the live fix (60b7748) records an agent-policy escalation (e.g. POL-004) as codes; it never raises
      expect(Object.keys(s.agent).sort()).toEqual(['agentId', 'band', 'escalated', 'overriddenBy', 'raised', 'reason', 'reviewedAt', 'status', 'verdict', 'version']);
      expect(s.agent.overriddenBy.every(c => /^[A-Z0-9_-]{1,32}$/.test(c))).toBe(true);
      if (s.agent.escalated) expect(s.agent.raised).toBe(false);
      expect(s.agent).toMatchObject({ version: AGENT_REVIEW_VERSION, agentId: REVIEW_AGENT_ID });
      expect(['done', 'skipped']).toContain(s.agent.status);
      if (s.agent.verdict !== null) expect(AGENT_VERDICTS).toContain(s.agent.verdict);
      if (s.agent.reason !== null) expect(s.agent.reason).toMatch(/^[a-z0-9_]{1,64}$/);
      if (s.agent.raised) expect(s.agent).toMatchObject({ verdict: 'BLOCK', band: 'high', status: 'done' });
      else expect(s.agent.band).toBe('grey');   // raise-only: never lower, never critical
    }
    expect(withAgent.filter(s => s.agent.status === 'done').length).toBe(r.done);
    const raised = new Set(withAgent.filter(s => s.agent.raised).map(s => s.checkoutId));
    for (const a of (await runActions()).filter(x => x.basis === 'agent_raise')) {
      expect(raised.has(a.checkoutId)).toBe(true);
      expect(a).toMatchObject({ band: 'high', deterministicBand: 'grey', outcome: 'would_have' });
    }

    const greyEvents = bus.filter(e => e.data?.mode === 'payments_grey_review');
    console.log(`[payments-2] bus: ${bus.length} events, ${greyEvents.length} grey-review agent events`);
    if (r.done > 0) expect(greyEvents.length).toBeGreaterThan(0);
    for (const e of greyEvents) for (const k of Object.keys(e.data)) expect(BUS_EVENT_KEYS.has(k), `${e.type}.${k}`).toBe(true);
    for (const e of bus.filter(x => x.type?.startsWith('agent:') && x.data?.agentId === REVIEW_AGENT_ID)) expect(e.data.mode).toBe('payments_grey_review');
    const json = JSON.stringify(greyEvents);
    expect(json).not.toMatch(IDENTITY_RE);
    expect(json).not.toMatch(/CHK-|PAC-|PHD-|PSIM-/);
    expect(json).not.toMatch(BIN_LEAK);
  }, 400000);

  it('cleanup leaves zero rows of the run in every pay_* table (P1 and P2) and its payments risk events', async () => {
    await ing.stop();   // no in-flight ingestion may re-add rows while the run is deleted
    await prevention.stop({ timeoutMs: PAID ? 130000 : 5000 });
    await sleep(1000);
    const pre = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    for (const t of ['pay_cards', 'pay_checkouts', 'pay_scores', 'pay_ground_truth', 'risk_events', 'pay_actions']) expect(pre[t], `${t} rows before cleanup`).toBeGreaterThan(0);
    const holds = await runHolds();
    expect(pre.pay_holds).toBe(holds.length);   // > 0 whenever a velocity hold fired in the run
    const deleted = await cleanupRun({ getDb: getDbOps, runId: RUN_ID });
    console.log(`[payments-2] cleanup ${JSON.stringify(deleted)}`);
    cleaned = true;
    expect(deleted).toEqual(pre);
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(Object.keys(left).sort()).toEqual(['cases', 'financial_ledger', 'pay_actions', 'pay_campaigns', 'pay_cards', 'pay_checkouts', 'pay_dispute_evidence', 'pay_disputes', 'pay_ground_truth', 'pay_holds', 'pay_losses', 'pay_scores', 'risk_events']);
    expect(Object.values(left).every(n => n === 0)).toBe(true);
    // independent of cleanup.js: query every pay_* table and the payments risk events directly
    for (const t of [...Object.keys(PAYMENTS_TABLES), ...Object.keys(PREVENTION_TABLES)]) expect((await queryAllByRun(db(), t, RUN_ID)).length, t).toBe(0);
    expect((await queryAllByRun(db(), 'risk_events', RUN_ID)).filter(r => r.domain === 'payments').length).toBe(0);
    const after = await snapshotSafety(db());   // cleanup touched no policy, containment or control either
    expect(stripProductionEvidence(after.policies)).toEqual(stripProductionEvidence(before.policies));
    expect(after.modes).toBe(before.modes);
    expect(after.manifests).toBe(before.manifests);
    expect(after.controls).toBe(before.controls);
  });
});
