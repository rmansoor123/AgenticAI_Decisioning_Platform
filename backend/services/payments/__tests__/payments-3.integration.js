// backend/services/payments/__tests__/payments-3.integration.js
// Payments P3 on the production stack (plan P3 Task 14a): checkouts through REAL Kafka + Postgres, chargebacks through the
// payments.disputes topic on its own consumer group, the REAL dispute service with the REAL FinancialLedger (Postgres
// financial_ledger, migration 028), evidence, case-queue rows, analyst actions with an in-process reviewer, the seeded
// simulated issuer, losses, risk events and the read-only ATO mirror; balanced postings; no identity value at rest, on open
// routes or on the WebSocket; no policy / containment / control change; cleanup to zero rows. Free by default;
// PAYMENTS_IT_DRAFTER=1 adds at most 2 paid drafts under a private Redis-backed $0.05 daily cap, cumulative across reruns
// (controller only, 14b).
/**
 * Prerequisites (14b): all Docker services up, DB_BACKEND=postgres, STREAMING_BACKEND=kafka, migrations 026-028 applied,
 * the gateway STOPPED. Time is driven by a test clock: chargebacks are produced on that clock (writeDisputes with an injected
 * now/sleep), so deadlines and decisions are reached without waiting. Audit is off (getAudit null): no permanent entry.
 * The dispute service is built exactly as disputes/boot.js builds it (one PaymentsLedger, ONE LossService shared with the
 * service and the routes (A17), one weights object for the evidence builder, the service and the simulated issuer (A19)),
 * but its sweep timer is NOT started: the suite sweeps by hand after moving the clock. No prevention is attached (P2 covers
 * it), so pay_actions / pay_holds stay untouched. The ATO mirror case reads a 5-minute window and leaves pay_losses exactly
 * as it found it (fix round 1, I1). Whole-table counts of every table P3 writes are compared before / after (I3).
 * Paid case (PAYMENTS_IT_DRAFTER=1): the drafter's late reconcile is 30 s per draft, so the case waits up to 240 s for the
 * drafter to go idle. The afterAll safety-net cleanup also runs when only the paid case is selected (-t "paid").
 * This file reads ground truth nowhere; it sits under __tests__/ (outside the label wall in any case).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import express from 'express';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { SafetyBudget } from '../../../agents/core/safety/budget.js';
import { getRedisClient, isRedisAvailable, closeRedis } from '../../../shared/common/redis-client.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { queryAllByRun, rowData } from '../../../agents/core/account-security/fields.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { DISPUTE_TABLES, LEDGER_TABLE } from '../tables.js';
import { DISPUTE_CASE_TYPE, DISPUTE_CASE_CHECKPOINT, DISPUTE_RISK_EVENT_TYPES, RISK_EVENT_DOMAIN } from '../constants.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { CheckoutStore } from '../stores.js';
import { PaymentsLedger, ledgerRowsOf } from '../disputes/ledger-adapter.js';
import { LossService } from '../disputes/losses.js';
import { createDisputeRiskEventWriter } from '../disputes/risk-events.js';
import { EvidenceBuilder } from '../disputes/evidence.js';
import { EVIDENCE_WEIGHTS, EVIDENCE_PHRASES } from '../disputes/evidence-config.js';
import { DisputeService, LABEL_VERSION } from '../disputes/dispute-service.js';
import { PaymentsDisputeIngestion } from '../disputes/dispute-ingestion.js';
import { AtoLossReader, ATO_SYNC_DEFAULTS } from '../disputes/ato-loss-reader.js';
import { LossStore } from '../disputes/stores.js';
import { createRepresentmentDrafter, DRAFTER_DEFAULTS } from '../disputes/drafter.js';
import { REASONS } from '../disputes/reasons.js';
import { createPaymentsDisputesRouter } from '../disputes/api.js';
import { createPaymentsRiskRouter } from '../api.js';
import { lossIdFor, evidenceIdFor, disputeCaseIdFor } from '../disputes/ids.js';
import { planRun } from '../simulator/plan.js';
import { selectMerchants, writeRun } from '../simulator/runner.js';
import { writeDisputes } from '../simulator/dispute-writer.js';
import { createSimulatedIssuerDecider, ISSUER_DECISION_MODEL } from '../simulator/issuer-decision.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { assertGatewayStopped } from './helpers/gateway-guard.js';
import { simRunIdFor } from '../simulator/ids.js';
import { snapshotSafety, countTables, stripProductionEvidence } from '../../ato/__tests__/helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = Number(process.env.PAYMENTS_IT_SEED ?? 1636);   // 0-9999 (run ids stay under 13 digits in a row); a seed no kept run uses
if (!Number.isInteger(SEED) || SEED < 0 || SEED > 9999) throw new Error('PAYMENTS_IT_SEED must be an integer 0-9999');
const ANCHOR_MS = Math.floor(Date.now() / 60000) * 60000;
const RUN_ID = simRunIdFor(SEED, ANCHOR_MS);   // the CLI's run id format
const PAID = process.env.PAYMENTS_IT_DRAFTER === '1';
const PAID_CAP_USD = 0.05;
/** I2 (fix round 1): the paid cap is CUMULATIVE across reruns: a Redis key private to this suite (never the shared
 *  safety:spend:payments_drafter partition), per UTC day (SafetyBudget appends the day; 1-day TTL). Before every draft the
 *  drafter asks the budget for the per-draft WORST case ($0.02), not only its $0.01 reserve, so a draft that could push the
 *  day's total above $0.05 is never started. */
const PAID_BUDGET_PREFIX = 'test:payments3:paid_spend';
const PAID_WORST_CASE_USD = DRAFTER_DEFAULTS.perDraftCapUsd;
const PAID_MAX_DRAFTS = 2;
const DAY_MS = 60000;   // one simulated day per minute of the test clock (the CLI default)
const TEST_SECRET = randomBytes(32).toString('hex');
const ADMIN = `it3-admin-${tag}-0123456789`;
const RTOKEN = `it3-reviewer-${tag}-0123456789abcdef`;
const ANALYST = { reviewerId: 'it3-analyst' };
const PROBE_TYPE = `payments-it3:probe-${tag}`;
const IDENTITY_RE = /BYR-|ctok_|cfp_|adr_|dvk_|ipk_|\b\d{1,3}(?:\.\d{1,3}){3}\b/;
/** I3 (fix round 1): whole-table counts of every table P3 writes; the gateway is stopped, so only this suite changes them. */
const TRACKED_TABLES = ['financial_ledger', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses', 'cases', 'risk_events'];
/** M1 (fix round 1): identity key names that must never appear in a P3 row, at any depth. */
const IDENTITY_KEYS = new Set(['bin', 'last4', 'cardToken', 'cardFingerprint', 'fingerprint', 'buyerId', 'deviceKey', 'ipKey', 'deviceFingerprint', 'ip', 'billingHash', 'shippingHash']);
/** Every network reason code (some are 4-digit strings, e.g. Mastercard 4837): the only legitimate collision with a last 4. */
const REASON_CODES = new Set(Object.values(REASONS.networks).flatMap(m => Object.keys(m)));
const keysDeep = (v, out = new Set()) => { if (Array.isArray(v)) v.forEach(x => keysDeep(x, out)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); keysDeep(x, out); } return out; };
const OTHER_TABLES = ['sellers', 'payments', 'buyer_checks', 'transactions', 'seller_risk_profiles', 'auth_events', 'ato_actions', 'pay_actions'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const bus = [];
const clock = { t: ANCHOR_MS + 86400000 };   // one real day after the anchor: every checkout of the run is in the past
const now = () => clock.t;
let streaming, ing, disputeIng, service, losses, drafter = null, plan, before, countsBefore, trackedBefore, paidSpentBefore = 0, unsubscribe, cleaned = false, server;
const walked = { submitted: 0, accepted: 0 };   // what the analyst walk did (read by the terminal case)

const runDisputes = () => queryAllByRun(db(), 'pay_disputes', RUN_ID);
const runEvidence = () => queryAllByRun(db(), 'pay_dispute_evidence', RUN_ID);
const runLosses = () => queryAllByRun(db(), 'pay_losses', RUN_ID);
const runCheckouts = async () => (await new CheckoutStore({ getDb: getDbOps }).listByRun(RUN_ID)).filter(c => c.ts);
const postingKeysOf = (disputes, lossRows) => [...new Set([
  ...disputes.flatMap(d => Object.values(d.postings || {}).map(p => p?.postingKey)),
  ...lossRows.map(l => l.posting?.postingKey)
].filter(k => typeof k === 'string'))].sort();
/** The ledger rows of the run, by the posting keys its disputes and losses recorded (the one lookup, A3). */
const ledgerRowsFor = async (keys) => { const out = []; for (const k of keys) out.push(...await ledgerRowsOf(db(), k)); return out; };
/** Net cents of one account: credits positive, debits negative. */
const net = (rows, account) => rows.filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
const sum = (xs) => xs.reduce((s, x) => s + x, 0);
const base = () => `http://127.0.0.1:${server.address().port}`;
const post = (path, body, headers) => fetch(`${base()}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

async function waitGroup(group, ms = 45000) {
  const end = Date.now() + ms;
  for (;;) {
    if (Date.now() > end) throw new Error('consumer group did not become Stable');
    const c = group?._kafkaConsumer;
    if (c) { try { const g = await c.describeGroup(); if (g?.state === 'Stable' && g.members?.length) break; } catch { /* forming */ } }
    await sleep(500);
  }
  await sleep(2000);
}

/** Paid only: the drafter is idle (nothing queued, nothing in flight incl. the 30 s late reconcile), bounded. */
async function waitDrafterIdle(ms) {
  if (!drafter) return true;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = drafter.status();
    if (s.queued === 0 && s.inFlight === 0) return true;
    await sleep(2000);
  }
  return false;
}

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('payments-3.integration requires DB_BACKEND=postgres');
  for (const t of [...Object.keys(DISPUTE_TABLES), ...Object.keys(LEDGER_TABLE)]) await db().count(t);   // throws if 028 is missing
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  trackedBefore = await countTables(db(), TRACKED_TABLES);
  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('payments-3.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  await assertGatewayStopped({ streaming, suite: 'payments-3.integration' });   // P3 final review I1: fail fast, before anything is produced
  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });
  getEventBus().publish(PROBE_TYPE, { probe: tag });   // A4: proves the subscription sees events (the leak check is not vacuous)

  // Built as disputes/boot.js builds the component (A17 one LossService, A19 one weights object), sweep timer not started.
  const weights = EVIDENCE_WEIGHTS;
  const ledger = new PaymentsLedger({ getDb: getDbOps, clock: now });   // the REAL FinancialLedger (getLedger) on Postgres
  const riskEvents = createDisputeRiskEventWriter({ getDb: getDbOps, clock: now });
  losses = new LossService({ getDb: getDbOps, ledger, riskEvents, getAudit: () => null, clock: now, log: (m) => console.warn(m) });
  if (PAID) {
    drafter = createRepresentmentDrafter({
      env: { PAYMENTS_DISPUTE_DRAFTER: 'true', PAYMENTS_DRAFTER_MAX_PER_RUN: String(PAID_MAX_DRAFTS), PAYMENTS_DRAFTER_MAX_PER_HOUR: String(PAID_MAX_DRAFTS), PAYMENTS_DRAFTER_DAILY_BUDGET_USD: String(PAID_CAP_USD) },
      redisProvider: () => null, log: (m) => console.warn(m)
    });
    // I2: Redis-backed and cumulative across reruns (private key); no Redis -> the paid case refuses to start. The provider
    // throws while Redis is not ready, so the budget answers canSpend false (never a silent in-memory fallback).
    const redis = getRedisClient();
    if (!redis) throw new Error('payments-3 paid case requires CACHE_BACKEND=redis (cumulative paid cap)');
    for (const end = Date.now() + 10000; !isRedisAvailable() && Date.now() < end;) await sleep(200);
    if (!isRedisAvailable()) throw new Error('payments-3 paid case requires Redis (cumulative paid cap)');
    const inner = new SafetyBudget({ dailyCapUsd: PAID_CAP_USD, redisProvider: () => { if (!isRedisAvailable()) throw new Error('redis_unavailable'); return redis; }, keyPrefix: PAID_BUDGET_PREFIX, defaultCapUsd: PAID_CAP_USD });
    paidSpentBefore = await inner.spentToday();
    if (!(await inner.canSpend(PAID_WORST_CASE_USD))) throw new Error(`payments-3 paid cap reached for today: $${paidSpentBefore} of $${PAID_CAP_USD} already spent by earlier runs`);
    drafter.budget = {
      canSpend: (estimateUsd) => inner.canSpend(Math.max(Number(estimateUsd) || 0, PAID_WORST_CASE_USD)),   // the worst case, not the reserve
      record: (costUsd) => inner.record(costUsd),
      spentToday: () => inner.spentToday()
    };
  }
  const evidence = new EvidenceBuilder({ getDb: getDbOps, weights, phrases: EVIDENCE_PHRASES, clock: now });
  service = new DisputeService({ getDb: getDbOps, ledger, losses, riskEvents, evidence, decider: createSimulatedIssuerDecider({ weights }), drafter, getAudit: () => null, weights, clock: now, log: (m) => console.warn(m) });

  const reviewers = { resolve: async (t) => (t === RTOKEN ? { reviewerId: 'it3-reviewer', active: true } : null) };
  const runtime = {
    disputes: { service, losses, drafter, status: () => ({ ...(disputeIng?.status() ?? {}), ...service.status() }) },
    disputesStatus: { enabled: true, reason: null },
    drafterStatus: PAID ? { enabled: true, reason: null } : { enabled: false, reason: 'disabled_by_env' }
  };
  const app = express();
  app.use(express.json());
  app.use('/d', createPaymentsDisputesRouter({ getRuntime: () => runtime, getReviewerStore: () => reviewers, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }), now }));
  app.use('/p', createPaymentsRiskRouter({ getDb: getDbOps, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), now }));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });

  ing = createPaymentsIngestion({ getDb: getDbOps, secret: TEST_SECRET, groupId: `payments-ingestion-it3-${tag}`, log: (m) => console.warn(m) });
  await ing.start({ streaming });
  for (const { group } of ing.groups) await waitGroup(group);
  disputeIng = new PaymentsDisputeIngestion({ service, groupId: `payments-disputes-it3-${tag}`, log: (m) => console.warn(m) });
  await disputeIng.start({ streaming });
  await waitGroup(disputeIng.group);

  const merchants = await selectMerchants({ getDb: getDbOps, count: 5, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, hasher: createKeyedHasher(TEST_SECRET), merchants, buyers: 60, anchorMs: ANCHOR_MS, minutes: 30, historyDays: 3 });
  await writeRun({ plan, getDb: getDbOps, produce: (topic, key, value) => streaming.produce(topic, key, value) });
  for (const end = Date.now() + 180000; Date.now() < end;) {
    const rows = await runCheckouts();
    if (rows.length >= plan.counts.checkouts && rows.every(r => r.issuer)) break;
    await sleep(2000);
  }
  // Every chargeback is produced on the test clock: each "sleep" moves the clock, so the whole schedule takes no real time.
  await writeDisputes({ plan, dayMs: DAY_MS, now, sleep: async (ms) => { clock.t += ms; }, produce: (topic, key, value) => streaming.produce(topic, key, value) });
  // eventsReceived counts an event when its intake STARTS: wait for every row with its intake follow-ups done.
  for (const end = Date.now() + 120000; Date.now() < end;) {
    const ds = await runDisputes();
    if (ds.length >= plan.disputes.length && ds.every(d => d.followUpsDone === true)) break;
    await sleep(1000);
  }
  console.log(`[payments-3] ${RUN_ID}: ${plan.counts.checkouts} checkouts, ${plan.disputes.length} chargebacks; intake ${JSON.stringify(disputeIng.status())}`);
}, 600000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[payments-3] ${what} failed: ${err?.code || err?.message}`);
  try { await disputeIng?.stop(); } catch (err) { warn('dispute ingestion stop')(err); }
  try { await ing?.stop(); } catch (err) { warn('ingestion stop')(err); }
  try { await service?.stop({ timeoutMs: 5000 }); } catch (err) { warn('dispute service stop')(err); }
  try { await drafter?.stop({ timeoutMs: PAID ? 120000 : 5000 }); } catch (err) { warn('drafter stop')(err); }
  // safety net (also under -t "paid"): the cleanup case deletes and asserts; this only acts when it did not run
  if (!cleaned) {
    try {
      await sleep(1000);
      const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
      if (Object.values(left).some(n => n > 0)) { await cleanupRun({ getDb: getDbOps, runId: RUN_ID }); console.warn(`[payments-3] safety-net cleanup of ${RUN_ID}`); }
    } catch (err) { warn('safety-net cleanup')(err); }
  }
  unsubscribe?.();
  if (PAID) { try { await closeRedis(); } catch (err) { warn('redis close')(err); } }
  await new Promise(r => (server ? server.close(() => r()) : r()));
}, 300000);

describe('Payments P3 on the production stack (disputes, ledger, losses; gateway stopped)', () => {
  it('every planned chargeback was ingested and opened with a balanced SUSPENSE posting, evidence and a gated case', async () => {
    const ds = await runDisputes();
    expect(plan.disputes.length).toBeGreaterThan(3);
    expect(ds).toHaveLength(plan.disputes.length);
    expect(disputeIng.status()).toMatchObject({ eventsReceived: plan.disputes.length, eventsRejected: 0, eventsFailed: 0 });
    expect(service.status()).toMatchObject({ rejected: 0, opened: plan.disputes.length, followUpFailed: 0 });
    const evs = new Map((await runEvidence()).map(e => [e.disputeId, e]));
    for (const d of ds) {
      expect(d).toMatchObject({ state: 'evidence_due', runId: RUN_ID, simulated: true, refused: null, attention: null, followUpsDone: true });
      expect(d.disputeId).toMatch(/^PDS-[a-p]{20}$/);
      expect(d.postings.opened).toMatchObject({ status: 'posted', amountCents: d.amountCents });
      expect(d.postings.opened.postingKey).toMatch(/^PLG-[a-p]{20}$/);
      expect(d.caseId).toBe(disputeCaseIdFor(d.disputeId));
      const c = rowData(await db().getById('cases', 'case_id', d.caseId));
      expect(c).toMatchObject({ type: DISPUTE_CASE_TYPE, checkpoint: DISPUTE_CASE_CHECKPOINT, sellerId: null, entityId: d.disputeId, runId: RUN_ID, simulated: true, status: 'OPEN' });
      const ev = evs.get(d.disputeId);
      expect(ev?.evidenceId).toBe(evidenceIdFor(d.disputeId));
      expect(ev.packet).toMatchObject({ version: 1, source: 'manual' });
      expect(ev.facts.length).toBeGreaterThan(0);
      expect(PAID ? ['skipped', 'queued', 'pending', 'passed', 'rejected', 'failed', 'timeout'] : ['skipped']).toContain(ev.draft.status);   // R3: no drafter -> the manual packet stands
    }
    const ledger = await ledgerRowsFor(postingKeysOf(ds, []));
    expect(ledger).toHaveLength(ds.length * 2);
    const opened = sum(ds.map(d => d.amountCents));
    expect(net(ledger, 'SUSPENSE')).toBe(-opened);     // DISPUTE_OPENED debits SUSPENSE ...
    expect(net(ledger, 'SETTLEMENT')).toBe(opened);    // ... and credits SETTLEMENT
    for (const r of ledger) expect(r.metadata).toEqual({ source: 'payments', postingKind: 'opened', simulated: true });
    expect(JSON.stringify(ledger)).not.toMatch(/CHK-|PDS-|PDR-|PSIM-|SLR-|BYR-/);   // the ledger read routes are open: opaque keys only
  });

  // Runs second (file order), while the drafted disputes are still evidence_due.
  it.skipIf(!PAID)('paid: at most 2 drafts under the private cap; each stored with its status and codes, identity-free', async () => {
    if (!(await waitDrafterIdle(240000))) console.warn('[payments-3] drafter still busy after 240 s');
    const s = drafter.status();
    console.log(`[payments-3] drafter ${JSON.stringify(s)}`);
    expect(s.caps).toMatchObject({ maxPerRun: PAID_MAX_DRAFTS, maxPerHour: PAID_MAX_DRAFTS, dailyBudgetUsd: PAID_CAP_USD });
    expect(s.done + s.failed + s.timeouts).toBeGreaterThanOrEqual(1);
    expect(s.done + s.failed + s.timeouts).toBeLessThanOrEqual(PAID_MAX_DRAFTS);
    const spent = await drafter.budget.spentToday();
    expect(spent - paidSpentBefore).toBeCloseTo(s.chargedUsd, 6);   // the private Redis key carried every charge of this run
    expect(spent).toBeLessThanOrEqual(PAID_CAP_USD + 1e-9);   // cumulative over every rerun today: never above the cap
    expect(s.chargedUsd).toBeLessThanOrEqual(PAID_CAP_USD);
    const evs = await runEvidence();
    const drafted = evs.filter(e => ['passed', 'rejected', 'failed', 'timeout'].includes(e.draft?.status));
    expect(drafted.length).toBeGreaterThan(0);
    expect(drafted.length).toBeLessThanOrEqual(PAID_MAX_DRAFTS);
    for (const e of drafted) {
      expect(Array.isArray(e.draft.codes)).toBe(true);   // R3: a rejected draft is kept with its codes
      expect(e.draft.attemptId).toMatch(/^PDA-[a-p]{16}$/);
      expect(JSON.stringify(e.draft)).not.toMatch(IDENTITY_RE);
      if (e.draft.applied) expect(e.packet).toMatchObject({ version: 2, source: 'draft' });
      else expect(e.packet).toMatchObject({ version: 1, source: 'manual' });   // failure / rejection leaves the manual packet
    }
    console.log(`[payments-3] drafts: ${JSON.stringify(drafted.map(e => ({ status: e.draft.status, codes: e.draft.codes, applied: e.draft.applied })))}; charged $${s.chargedUsd}`);
  }, 300000);

  it('analyst walk: approve + submit, edit + approve + submit, accept; a forged reviewer is refused; write-off and refund', async () => {
    const open = (await runDisputes()).filter(d => d.state === 'evidence_due' && Date.parse(d.dueAt) - now() > 4 * DAY_MS).sort((x, y) => x.disputeId.localeCompare(y.disputeId)).slice(0, 3);
    expect(open.length).toBeGreaterThanOrEqual(2);
    const [a, b, c] = open;
    const versionOf = async (id) => (await service.evidenceStore.get(evidenceIdFor(id))).packet.version;   // a paid draft may have made it v2
    const va = await versionOf(a.disputeId);
    await service.approvePacket({ disputeId: a.disputeId, packetVersion: va, reviewer: ANALYST });
    expect(await service.submit({ disputeId: a.disputeId, packetVersion: va, reviewer: ANALYST })).toMatchObject({ state: 'submitted' });
    walked.submitted++;
    const evB = await service.evidenceStore.get(evidenceIdFor(b.disputeId));
    const vb = (await service.editPacket({ disputeId: b.disputeId, packetVersion: evB.packet.version, sections: evB.manualPacket.sections.slice(0, 1), reviewer: ANALYST })).packetVersion;
    expect(vb).toBe(evB.packet.version + 1);
    await service.approvePacket({ disputeId: b.disputeId, packetVersion: vb, reviewer: ANALYST });
    expect(await service.submit({ disputeId: b.disputeId, packetVersion: vb, reviewer: ANALYST })).toMatchObject({ state: 'submitted' });
    walked.submitted++;
    if (c) {
      expect(await service.accept({ disputeId: c.disputeId, reasonCode: 'confirmed_fraud', reviewer: ANALYST })).toMatchObject({ state: 'accepted', postingStatus: 'posted' });
      walked.accepted++;
    }

    // R2 on the real router: a reviewer named in the body is a 400 (never used); no reviewer token is a 401; nothing moves.
    expect((await post(`/d/${a.disputeId}/accept`, { reasonCode: 'confirmed_fraud', reviewerId: 'mallory' }, { 'x-safety-admin-token': ADMIN, 'x-safety-reviewer-token': RTOKEN })).status).toBe(400);
    expect((await post(`/d/${a.disputeId}/accept`, { reasonCode: 'confirmed_fraud' }, { 'x-safety-admin-token': ADMIN })).status).toBe(401);
    expect((await post(`/d/${a.disputeId}/accept`, { reasonCode: 'confirmed_fraud' }, { 'x-safety-reviewer-token': RTOKEN })).status).toBe(401);
    expect((await service.get(a.disputeId)).state).toBe('submitted');
    // A valid token on a submitted dispute reaches the service, which refuses the transition (409, never a second outcome).
    const refused = await post(`/d/${a.disputeId}/accept`, { reasonCode: 'confirmed_fraud' }, { 'x-safety-admin-token': ADMIN, 'x-safety-reviewer-token': RTOKEN });
    expect(refused.status).toBe(409);
    expect((await service.get(a.disputeId)).state).toBe('submitted');
    for (const d of [a, b]) expect((await service.get(d.disputeId)).submission).toMatchObject({ reviewerId: ANALYST.reviewerId, approvedBy: ANALYST.reviewerId });

    const disputed = new Set((await runDisputes()).map(d => d.checkoutId));
    const free = (await runCheckouts()).filter(x => x.issuer?.decision === 'approved' && !disputed.has(x.checkoutId)).sort((x, y) => x.checkoutId.localeCompare(y.checkoutId));
    expect(free.length).toBeGreaterThanOrEqual(2);
    const w = await losses.writeOff({ checkoutId: free[0].checkoutId, amountUsd: Math.min(1, free[0].amount), reasonCode: 'confirmed_fraud', reviewer: ANALYST });
    const r = await losses.refund({ checkoutId: free[1].checkoutId, amountUsd: Math.min(1, free[1].amount), reasonCode: 'goodwill', reviewer: ANALYST });
    expect([w.status, r.status]).toEqual(['recorded', 'recorded']);
    expect(w.loss).toMatchObject({ source: 'write_off', basis: 'analyst', reviewerId: ANALYST.reviewerId, runId: RUN_ID, simulated: true, posting: { status: 'posted' } });
    expect(r.loss).toMatchObject({ source: 'refund', basis: 'analyst', reviewerId: ANALYST.reviewerId, runId: RUN_ID, simulated: true, posting: { status: 'posted' } });
    // Idempotent: the same write-off again answers exists and posts nothing new.
    expect((await losses.writeOff({ checkoutId: free[0].checkoutId, amountUsd: Math.min(1, free[0].amount), reasonCode: 'confirmed_fraud', reviewer: ANALYST })).status).toBe('exists');
  });

  it('after the decision delays and deadlines every dispute is terminal; postings balanced; losses, risk events and labels complete', async () => {
    clock.t += 70 * DAY_MS;   // past every response deadline and every issuer decision delay
    await service.sweep();
    await service.sweep();
    const ds = await runDisputes();
    const ls = await runLosses();
    expect(ds).toHaveLength(plan.disputes.length);
    for (const d of ds) {
      expect(['won', 'lost', 'accepted']).toContain(d.state);
      expect(d.followUpsDone).toBe(true);
      expect(d.label).toMatchObject({ version: LABEL_VERSION, outcome: d.state, decidedBy: d.outcome.decidedBy });
      expect(d.postings[d.state].status).toBe('posted');   // a clean run: nothing refused, nothing imbalanced
      expect(d.attention).toBeNull();
      const c = rowData(await db().getById('cases', 'case_id', d.caseId));
      expect(c).toMatchObject({ status: 'RESOLVED', resolution: { won: 'DISPUTE_WON', lost: 'DISPUTE_LOST', accepted: 'DISPUTE_ACCEPTED' }[d.state] });
      if (d.state === 'won') { expect(d.lossId).toBeNull(); continue; }
      const loss = ls.find(l => l.lossId === lossIdFor(d.state === 'accepted' ? 'chargeback_accepted' : 'chargeback_lost', d.disputeId));
      expect(loss, `loss of ${d.disputeId}`).toBeTruthy();
      expect(loss).toMatchObject({ amountCents: d.postings.opened.amountCents, disputeId: d.disputeId, basis: { simulated_issuer: 'simulated_issuer', deadline_missed: 'deadline_missed', analyst_accepted: 'analyst' }[d.outcome.decidedBy] });
    }
    // Who decided (R6): the two submitted disputes by the simulated issuer, the accepted one by the analyst, the rest by the deadline.
    const decided = ds.filter(d => d.outcome.decidedBy === 'simulated_issuer');
    const accepted = ds.filter(d => d.outcome.decidedBy === 'analyst_accepted');
    expect(walked.submitted).toBe(2);
    expect(decided).toHaveLength(walked.submitted);
    expect(accepted).toHaveLength(walked.accepted);
    expect(ds.filter(d => d.outcome.decidedBy === 'deadline_missed')).toHaveLength(ds.length - decided.length - accepted.length);
    for (const d of decided) {
      expect(d.outcome.model).toBe(ISSUER_DECISION_MODEL.version);
      expect(d.outcome.strength).toBe(d.submission.strength);   // A19: one weights object for the service and the issuer
    }
    for (const d of ds.filter(x => x.state === 'lost' && x.outcome.decidedBy === 'deadline_missed')) expect(d.submission).toBeNull();

    const ledger = await ledgerRowsFor(postingKeysOf(ds, ls));
    const posted = (p) => p?.status === 'posted';
    expect(ledger).toHaveLength(2 * (ds.length + ds.filter(d => posted(d.postings[d.state])).length + ls.filter(l => !l.disputeId && posted(l.posting)).length));
    expect(net(ledger, 'SUSPENSE')).toBe(0);   // every opened amount left SUSPENSE (won: reversed; lost / accepted: to FRAUD_LOSS)
    expect(net(ledger, 'FRAUD_LOSS')).toBe(-sum(ls.filter(l => posted(l.posting)).map(l => l.amountCents)));
    const debit = ledger.filter(x => x.entryType === 'DEBIT').reduce((s, x) => s + Math.round(x.amount * 100), 0);
    const credit = ledger.filter(x => x.entryType === 'CREDIT').reduce((s, x) => s + Math.round(x.amount * 100), 0);
    expect(debit).toBe(credit);
    for (const x of ledger) expect(x.metadata).toMatchObject({ source: 'payments', simulated: true });
    expect(JSON.stringify(ledger)).not.toMatch(IDENTITY_RE);
    // I3: the whole table grew by exactly the rows under the run's recorded keys (a pair under an unexpected key is caught)
    expect((await db().count('financial_ledger')) - trackedBefore.financial_ledger).toBe(ledger.length);
    expect(ls.map(l => l.source).sort()).toEqual([...ds.filter(d => d.state !== 'won').map(d => (d.state === 'accepted' ? 'chargeback_accepted' : 'chargeback_lost')), 'refund', 'write_off'].sort());

    const events = (await queryAllByRun(db(), 'risk_events', RUN_ID)).filter(e => e.domain === RISK_EVENT_DOMAIN && e.eventType !== 'CHECKOUT_SCORED');
    expect(events.filter(e => e.eventType === DISPUTE_RISK_EVENT_TYPES.DISPUTE_LOST)).toHaveLength(ds.filter(d => d.state === 'lost').length);
    expect(events.filter(e => e.eventType === DISPUTE_RISK_EVENT_TYPES.LOSS_POSTED)).toHaveLength(ls.length);
    expect(events).toHaveLength(ds.filter(d => d.state === 'lost').length + ls.length);
    for (const e of events) {
      expect(e.merchantId).toMatch(/^SLR-/);
      expect(Object.keys(e)).not.toContain('sellerId');   // merchant-keyed: the seller-level readers never count it
      expect(e).toMatchObject({ riskScore: null, simulated: true });
      expect(Object.keys(e.metadata).sort()).toEqual(e.eventType === DISPUTE_RISK_EVENT_TYPES.DISPUTE_LOST ? ['amountUsd', 'decidedBy', 'disputeId', 'reasonCategory'] : ['amountUsd', 'basis', 'lossId', 'reasonCategory', 'source']);
    }
    expect(JSON.stringify(events)).not.toMatch(IDENTITY_RE);
    const caseRows = (await queryAllByRun(db(), 'cases', RUN_ID)).filter(c => c.type === DISPUTE_CASE_TYPE);
    expect(caseRows).toHaveLength(ds.length);
    expect(JSON.stringify(caseRows)).not.toMatch(IDENTITY_RE);
    const count = (xs, key) => xs.reduce((m, x) => { const k = key(x); m[k] = (m[k] || 0) + 1; return m; }, {});
    console.log(`[payments-3] outcomes ${JSON.stringify(count(ds, d => `${d.state}:${d.outcome.decidedBy}`))}, losses ${JSON.stringify(count(ls, l => l.source))}, ledger rows ${ledger.length}, risk events ${events.length}`);
  });

  // I1 (fix round 1): the reader reads a 5-minute window (the test's own event is 60 s old), so it cannot mirror the live
  // ATO history; and the case leaves pay_losses exactly as it found it: any mirror row it caused (its own, or a live
  // FUNDS_LOST row of the last minutes) is deleted and verified by id, and a pre-existing mirror row the reader's removal
  // pass dropped (its ATO source already gone) is restored unchanged. No row carrying a seller id is left behind.
  it('the ATO funds_lost mirror is read-only and follows its source; the case leaves pay_losses unchanged', async () => {
    const id = `RE-ATO-FL-it3${tag}`;
    const mirrorId = lossIdFor('ato_funds_lost', id);
    const store = new LossStore({ getDb: getDbOps });
    const preRows = await store.listBySource('ato_funds_lost');
    const preIds = new Set(preRows.map(r => r.lossId));
    const preCount = await db().count('pay_losses');
    await db().insert('risk_events', 'event_id', id, { eventId: id, sellerId: 'SLR-IT3-NOPE', domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd: 12.34, currency: 'USD', caseId: 'CASE-ATO-IT3', journalEntryIds: [], payoutEventIds: [] }, createdAt: new Date(Date.now() - 60000).toISOString(), runId: `${RUN_ID}-ato`, simulated: true });
    const reader = new AtoLossReader({ getDb: getDbOps, config: { ...ATO_SYNC_DEFAULTS, lookbackDays: 5 / 1440 } });
    const survivors = [];   // asserted after the clean-up, so it never hides a failure of the case itself
    try {
      expect((await reader.sync()).mirrored).toBeGreaterThanOrEqual(1);
      expect(rowData(await db().getById('pay_losses', 'loss_id', mirrorId))).toMatchObject({ amountCents: 1234, source: 'ato_funds_lost', basis: 'ato_recovery', posting: null, sourceRef: id, subjectKind: 'seller' });
      expect(rowData(await db().getById('risk_events', 'event_id', id))).toMatchObject({ domain: 'ato', eventType: 'FUNDS_LOST' });   // the source is never touched
      await db().delete('risk_events', 'event_id', id);
      await reader.sync();
      expect(rowData(await db().getById('pay_losses', 'loss_id', mirrorId))).toBeNull();   // follows its source
    } finally {
      try { await db().delete('risk_events', 'event_id', id); } catch { /* already deleted */ }
      for (const r of await store.listBySource('ato_funds_lost')) {
        if (preIds.has(r.lossId)) continue;
        await db().delete('pay_losses', 'loss_id', r.lossId);   // a mirror row this case caused
        if (rowData(await db().getById('pay_losses', 'loss_id', r.lossId))) survivors.push(r.lossId);
        if (r.lossId !== mirrorId) console.warn('[payments-3] removed a mirror row of a live FUNDS_LOST event the ATO case caused');
      }
      for (const r of preRows) {
        if (await store.get(r.lossId)) continue;
        await db().insert('pay_losses', 'loss_id', r.lossId, r);   // restored unchanged: the case never removes a row it did not create
        console.warn('[payments-3] restored a pre-existing mirror row the reader dropped');
      }
    }
    expect(survivors, 'mirror rows this case caused that survived their delete').toEqual([]);
    expect(rowData(await db().getById('risk_events', 'event_id', id))).toBeNull();
    expect((await store.listBySource('ato_funds_lost')).map(r => r.lossId).sort()).toEqual([...preIds].sort());
    expect(await db().count('pay_losses')).toBe(preCount);
  });

  it('privacy: no identity value at rest in P3 rows; open overview and status counts only; admin views masked; nothing on the WebSocket', async () => {
    const disputes = await runDisputes();
    const evidence = await runEvidence();
    const lossRows = await runLosses();
    expect(disputes.length).toBeGreaterThan(0);
    expect(evidence.length).toBe(disputes.length);
    const rows = [...disputes, ...evidence, ...lossRows];
    const text = JSON.stringify(rows);
    expect(text).not.toMatch(IDENTITY_RE);
    for (const r of rows) expect(findPanLike(r)).toBeNull();
    const checkouts = await runCheckouts();
    // M1 (fix round 1): the prefixed identity values are covered by IDENTITY_RE above; the unprefixed ones are the BIN
    // (6 digits: cannot collide with a reason code) and the last 4 (skipped only when it equals a network reason code).
    expect(checkouts.length).toBeGreaterThan(0);
    let scanned = 0;
    for (const c of checkouts) {
      if (c.bin) { expect(text, 'a BIN at rest').not.toContain(`"${c.bin}"`); scanned++; }
      if (c.last4 && !REASON_CODES.has(String(c.last4))) { expect(text, 'a last 4 at rest').not.toContain(`"${c.last4}"`); scanned++; }
    }
    expect(scanned).toBeGreaterThan(0);
    const keys = keysDeep(rows);
    for (const k of IDENTITY_KEYS) expect(keys.has(k), `identity key ${k} in a P3 row`).toBe(false);

    const o = await (await fetch(`${base()}/p/overview?hours=720`)).json();
    expect(o.data.disputes.total).toBeGreaterThanOrEqual(plan.disputes.length);   // non-vacuous (other runs in the window may add)
    expect(o.data.disputes.losses.count).toBeGreaterThanOrEqual(lossRows.length);
    expect(JSON.stringify(o)).not.toMatch(/PDS-|PEV-|PLS-|PLG-|PDR-|CASE-PAY-|CHK-|SLR-|PSIM-|BYR-/);
    const st = await (await fetch(`${base()}/p/status`)).json();
    expect(st.data.disputes).toMatchObject({ enabled: true, eventsReceived: plan.disputes.length });
    expect(st.data.drafter.enabled).toBe(PAID);
    expect(JSON.stringify(st)).not.toMatch(/PDS-|PLS-|PLG-|CHK-|SLR-|PSIM-|BYR-/);

    expect((await fetch(`${base()}/d?hours=720`)).status).toBe(401);
    const list = await (await fetch(`${base()}/d?hours=720&limit=200`, { headers: { 'x-safety-admin-token': ADMIN } })).json();
    expect(list.data.disputes.filter(d => d.runId === RUN_ID)).toHaveLength(disputes.length);
    const detail = await (await fetch(`${base()}/d/${disputes[0].disputeId}`, { headers: { 'x-safety-admin-token': ADMIN } })).json();
    expect(detail.data.disputeId).toBe(disputes[0].disputeId);
    expect(JSON.stringify([list, detail])).not.toMatch(IDENTITY_RE);

    expect(bus.some(e => e.type === PROBE_TYPE)).toBe(true);   // A4: the subscription saw the probe
    const json = JSON.stringify(bus.filter(e => e.type !== PROBE_TYPE));
    expect(json).not.toMatch(/payments[.:]disputes|PDS-|PDR-|PDE-|PEV-|PLS-|PLG-|CASE-PAY-|PDA-/);
    expect(json).not.toContain(RUN_ID);
    expect(json).not.toContain('"domain":"payments"');
    for (const d of disputes) { expect(json).not.toContain(d.disputeId); expect(json).not.toContain(d.checkoutId); }
  });

  it('no policy, containment or control change; production tables unchanged; risk events and cases only of this run', async () => {
    const after = await snapshotSafety(db());
    expect(stripProductionEvidence(after.policies)).toEqual(stripProductionEvidence(before.policies));   // the stopped gateway runs no demoter
    expect(after.modes).toBe(before.modes);
    expect(after.manifests).toBe(before.manifests);
    expect(after.controls).toBe(before.controls);
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
    // I3 (fix round 1): every table P3 writes grew by exactly this run's rows (the ATO case left pay_losses / risk_events as found)
    const ds = await runDisputes();
    const ls = await runLosses();
    const runCases = (await queryAllByRun(db(), 'cases', RUN_ID)).filter(c => c.type === DISPUTE_CASE_TYPE);
    expect(runCases).toHaveLength(plan.disputes.length);
    const expected = {
      financial_ledger: (await ledgerRowsFor(postingKeysOf(ds, ls))).length,
      pay_disputes: ds.length,
      pay_dispute_evidence: (await runEvidence()).length,
      pay_losses: ls.length,
      cases: runCases.length,   // written directly: no triage agent, no other case
      risk_events: (await queryAllByRun(db(), 'risk_events', RUN_ID)).filter(e => e.domain === RISK_EVENT_DOMAIN).length
    };
    const counts = await countTables(db(), TRACKED_TABLES);
    expect(Object.fromEntries(TRACKED_TABLES.map(t => [t, counts[t] - trackedBefore[t]]))).toEqual(expected);
  });

  it('cleanup by runId leaves zero rows (P3 tables, ledger rows by posting key, dispute cases, payments risk events)', async () => {
    await disputeIng.stop();   // no in-flight intake may re-add rows while the run is deleted
    await ing.stop();
    await service.stop({ timeoutMs: 5000 });
    await drafter?.stop({ timeoutMs: 120000 });
    await sleep(1000);
    const keys = postingKeysOf(await runDisputes(), await runLosses());
    const ledgerBefore = await ledgerRowsFor(keys);
    const pre = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(pre.pay_disputes).toBe(plan.disputes.length);
    expect(pre.pay_dispute_evidence).toBe(plan.disputes.length);
    expect(pre.cases).toBe(plan.disputes.length);
    expect(pre.financial_ledger).toBeGreaterThan(0);
    expect(pre.financial_ledger).toBe(ledgerBefore.length);
    expect(pre.pay_losses).toBeGreaterThan(0);
    const deleted = await cleanupRun({ getDb: getDbOps, runId: RUN_ID });
    console.log(`[payments-3] cleanup ${JSON.stringify(deleted)}`);
    cleaned = true;
    expect(deleted).toEqual(pre);
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(Object.keys(left).sort()).toEqual(['cases', 'financial_ledger', 'pay_actions', 'pay_campaigns', 'pay_cards', 'pay_checkouts', 'pay_dispute_evidence', 'pay_disputes', 'pay_ground_truth', 'pay_holds', 'pay_losses', 'pay_scores', 'risk_events']);
    expect(Object.values(left).every(n => n === 0)).toBe(true);
    // independent of cleanup.js: the P3 tables, the run's dispute cases, its ledger rows by the recorded posting keys
    for (const t of Object.keys(DISPUTE_TABLES)) expect((await queryAllByRun(db(), t, RUN_ID)).length, t).toBe(0);
    expect((await queryAllByRun(db(), 'cases', RUN_ID)).filter(c => c.type === DISPUTE_CASE_TYPE).length).toBe(0);
    expect((await ledgerRowsFor(keys)).length).toBe(0);
    expect((await queryAllByRun(db(), 'risk_events', RUN_ID)).filter(r => r.domain === RISK_EVENT_DOMAIN).length).toBe(0);
    // I3 (fix round 1): whole tables back to their counts before the suite (nothing under an unexpected key survives)
    expect(await countTables(db(), TRACKED_TABLES)).toEqual(trackedBefore);
    const after = await snapshotSafety(db());   // cleanup touched no policy, containment or control either
    expect(stripProductionEvidence(after.policies)).toEqual(stripProductionEvidence(before.policies));
    expect(after.modes).toBe(before.modes);
    expect(after.manifests).toBe(before.manifests);
    expect(after.controls).toBe(before.controls);
  });
});
