// backend/services/ato/__tests__/ato-2.integration.js
/**
 * ATO-2 on the production stack: Postgres with migrations 022 + 023, real Kafka, the gateway STOPPED (own consumer
 * group). The ATO_PACK rows must already exist (the gateway registers them at boot; 14b boots it once first). The policy
 * registry and the safety controls are loaded through READ-ONLY stores: this suite never writes a policy or control row.
 * The executor gets the real (read-only) SafetyControls, as the gateway passes them, so the kill switch is read live.
 * Free unless ATO_IT_REVIEW=1, which adds real grey-zone agent reviews under a PRIVATE in-memory budget of $0.10 (never the
 * shared review partition) and at most 3 reviews (maxPerHour 3); actual cost is reconciled from the cost tracker.
 * POST /api/ato/evaluate is NOT called here (14b calls it once), so every production row count must stay exactly equal.
 * One simulator run (8 free sellers, 6 days of history, 30 live minutes, all five campaigns) is deleted by runId at the
 * end: identity tables, ground truth and the prevention tables (ato_actions, kill_chain_states, step_up_challenges,
 * ato_payout_holds) must hold zero rows of it.
 * This file reads ground truth (labels) to pick attacked sellers for its assertions: it sits under __tests__/, which the
 * label wall does not scan (tests are not detection code). The prevention pipeline itself never sees labels.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import process from 'process';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';
import { SafetyControls, createDbControlsStore } from '../../../agents/core/safety/controls.js';
import { SafetyBudget } from '../../../agents/core/safety/budget.js';
import { SafetyRateLimiter } from '../../../agents/core/safety/llm-rate-limiter.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { STAGE_OF_TYPE } from '../../../agents/core/account-security/kill-chain.js';
import { ATO_TABLES, PREVENTION_TABLES } from '../tables.js';
import { createAtoIngestion } from '../ingestion.js';
import { createAtoPrevention } from '../prevention.js';
import { GreyZoneReviewer, REVIEW_DEFAULTS, trackerCostProbe } from '../review.js';
import { ATO_WEIGHTS } from '../scoring.js';
import { ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { ACCOUNT_FIELD, AUTH_TOPIC } from '../constants.js';
import { planRun } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { GroundTruthStore, ATTACK_TYPES } from '../simulator/ground-truth-store.js';
import { snapshotSafety, countTables, waitForConsumerReady, parseBaselineModes } from './helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = parseInt(tag, 16);
const RUN_ID = `SIM-IT2-${tag}`;
const GROUP = `ato-ingestion-it2-${tag}`;
const KAFKA_GROUP = `${GROUP}-${AUTH_TOPIC.replace(/\./g, '-')}`;
const PROBE_TYPE = `ato-it2:probe-${tag}`;
const PAID = process.env.ATO_IT_REVIEW === '1';
const PAID_CAP_USD = 0.10;
const PAID_MAX_REVIEWS = 3;
const ATO_IDS = Object.values(ATO_POLICY_IDS);
const OTHER_POLICIES = 25;   // Task 0 snapshot: 25 non-ATO policies (only TS-AGENT-PROMPT-INJECTION in block)
// Production tables this suite must leave exactly as they were (no /evaluate call here, so no risk_events allowance).
const OTHER_TABLES = ['sellers', 'ato_events', 'profile_updates', 'risk_events', 'seller_risk_profiles', 'cases', 'payouts', 'safety_verdicts', 'safety_audit_log', 'safety_labels'];
const ZERO_ROWS = { auth_events: 0, auth_sessions: 0, auth_devices: 0, account_change_journal: 0, seller_identities: 0, ato_ground_truth: 0, ato_actions: 0, kill_chain_states: 0, step_up_challenges: 0, ato_payout_holds: 0, seller_notifications: 0, ato_campaigns: 0, safety_labels: 0, risk_events: 0, cases: 0, ip_reputation: 0 };
const PREVENTION_INDEXES = [
  'idx_kill_chain_states_seller', 'idx_kill_chain_states_last', 'idx_kill_chain_states_run',
  'idx_step_up_challenges_session', 'idx_step_up_challenges_status_exp', 'idx_step_up_challenges_run',
  'idx_ato_actions_ts', 'idx_ato_actions_seller_ts', 'idx_ato_actions_policy_ts', 'idx_ato_actions_run',
  'idx_ato_payout_holds_seller', 'idx_ato_payout_holds_status_exp', 'idx_ato_payout_holds_run'
];
const CHANGE_TYPES = new Set(['EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET', 'BANK_CHANGED']);
const RISKY = new Set(['grey', 'high']);
const MAX_CHAIN_HITS = 200;   // core kill-chain cap: sellers above it are not checked for lost updates
const FALLBACK_REASONS = ['registry_unavailable', 'policy_not_registered', 'kill_switch', 'unknown_mode'];
const LABEL_VOCAB = new RegExp(`${ATTACK_TYPES.join('|')}|attackType|campaignId|labelId|CMP-|GT-CMP-`);
const IDS_ON_BUS = /\b(?:SES|AEV)-[A-Za-z0-9]/;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();

let streaming, ing, kafkaConsumer, prevention, reviewer, registry, controls, plan, ingested, unsubscribe, before, countsBefore, labels, secrets;
const busEvents = [];

/** Read-only views of the live stores: any write attempt throws (and would fail the run loudly). */
const readOnlyPolicies = () => {
  const live = createDbPolicyStore(getDbOps);
  return { loadAll: live.loadAll, load: live.load, save: async () => { throw new Error('read-only policy store (ATO-2 integration never writes policies)'); } };
};
const readOnlyControls = () => {
  const live = createDbControlsStore(getDbOps);
  return { load: live.load, save: async () => { throw new Error('read-only controls store (ATO-2 integration never writes controls)'); } };
};

/** Identity values the run carries (emails, phones, bank tokens, raw device fingerprints): none may leave the identity tables. */
function identitySecrets(p) {
  const out = new Set();
  for (const idt of p.identities) { out.add(idt.email); out.add(idt.phone); out.add(idt.bank?.token); }
  for (const e of p.events) {
    if (e.deviceFingerprint) out.add(e.deviceFingerprint);
    const after = e.change?.after;
    if (typeof after === 'string') out.add(after);
    else if (after?.token) out.add(after.token);
  }
  return [...out].filter(s => typeof s === 'string' && s.length >= 6);
}
const secretsIn = (json) => secrets.filter(s => json.includes(s));

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('ato-2.integration requires DB_BACKEND=postgres');
  for (const t of [...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES)]) await db().count(t);   // throws if 022/023 missing
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  registry = new PolicyRegistry({ store: readOnlyPolicies() });
  await registry.init();
  for (const id of ATO_IDS) if (registry.get(id)?.mode !== 'shadow') throw new Error(`${id} must exist in shadow: boot the gateway once on this branch (it registers ATO_PACK), then stop it`);
  controls = new SafetyControls({ store: readOnlyControls() });
  await controls.init();

  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('ato-2.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  unsubscribe = getEventBus().subscribe('*', (event) => { busEvents.push(event); });
  getEventBus().publish(PROBE_TYPE, { probe: tag });   // proves the subscription sees events (the leak check is not vacuous)

  if (PAID) {
    const { getATODetectionAgent } = await import('../../../agents/specialized/ato-detection-agent.js');
    reviewer = new GreyZoneReviewer({
      getAgent: () => getATODetectionAgent(),
      // private, in-memory (no Redis): never touches the shared safety:spend:account_review partition
      budget: new SafetyBudget({ dailyCapUsd: PAID_CAP_USD, redisProvider: () => null, keyPrefix: `safety:spend:ato-it-${tag}`, defaultCapUsd: PAID_CAP_USD }),
      limiter: new SafetyRateLimiter({ perMinute: REVIEW_DEFAULTS.callsPerMinute }),
      costProbe: trackerCostProbe(),
      config: { ...REVIEW_DEFAULTS, maxPerHour: PAID_MAX_REVIEWS, dailyBudgetUsd: PAID_CAP_USD },
      log: (m) => console.warn(m)
    });
  }
  ing = createAtoIngestion({ getDb: getDbOps, groupId: GROUP, log: (m) => console.warn(m) });
  prevention = createAtoPrevention({ getDb: getDbOps, getRegistry: () => registry, getAudit: () => null, getControls: () => controls, reviewer: reviewer ?? null, log: (m) => console.warn(m) });
  ing.setPrevention(prevention);
  await ing.start({ streaming });
  await waitForConsumerReady(ing, KAFKA_GROUP);
  kafkaConsumer = ing.group._kafkaConsumer;   // kept for afterAll: stop() releases the group handle

  const sellers = await selectSellers({ getDb: getDbOps, count: 8, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, sellers, anchorMs: Math.floor(Date.now() / 60000) * 60000, minutes: 30, historyDays: 6 });
  secrets = identitySecrets(plan);
  await writeRun({ plan, getDb: getDbOps, produce: (t, k, v) => streaming.produce(t, k, v) });

  const events = new EventStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD });
  const end = Date.now() + 240000;
  do {
    ingested = await events.listByRun(RUN_ID, plan.events.length + 10);
    if (ingested.length >= plan.events.length) break;
    await sleep(1000);
  } while (Date.now() < end);
  // The auth_events row is the commit marker; prevention runs right after it on per-seller queues. Wait for them (and
  // for the paid reviewer, whose verdicts settle deferred decisions back onto the same queues) to drain.
  const settle = Date.now() + (PAID ? 240000 : 60000);
  while (Date.now() < settle) {
    const r = reviewer?.status();
    if (prevention.queues.size === 0 && (!r || (r.inFlight === 0 && r.queued === 0))) break;
    await sleep(1000);
  }
  await sleep(2000);
  labels = await new GroundTruthStore({ getDb: getDbOps }).listByRun(RUN_ID);
}, 600000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[ato-2 cleanup] ${what} failed:`, String(err?.code || err?.message || err).slice(0, 200));
  try { unsubscribe?.(); } catch (err) { warn('unsubscribe')(err); }
  try { await ing?.stop(); } catch (err) { warn('ingestion stop')(err); }
  try { await prevention?.stop({ timeoutMs: 5000 }); } catch (err) { warn('prevention stop')(err); }
  try {
    if (kafkaConsumer) await kafkaConsumer.disconnect();
    if (streaming?.admin?.deleteGroups) await streaming.admin.deleteGroups([KAFKA_GROUP]);
  } catch (err) { warn('kafka consumer group')(err); }
  try {   // safety net: the last test cleans up and asserts; this only acts if it did not
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    if (Object.values(left).some(n => n > 0)) { await cleanupRun({ getDb: getDbOps, runId: RUN_ID }); console.warn(`[ato-2 cleanup] safety-net cleanup of ${RUN_ID}`); }
  } catch (err) { warn('run cleanup')(err); }
});

const runActions = () => queryAllByRun(db(), 'ato_actions', RUN_ID);
const runChains = () => queryAllByRun(db(), 'kill_chain_states', RUN_ID);
const takeoverSellers = () => new Set(labels.filter(l => l.attackType !== 'credential_stuffing').map(l => l.sellerId));

describe('ATO-2 on the real stack (all ATO policies shadow, read-only registry and controls)', () => {
  it('migration 023: the four prevention tables and their 13 indexes exist on real Postgres', async () => {
    const rows = await db().raw(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename IN (${Object.keys(PREVENTION_TABLES).map(() => '?').join(', ')})`, Object.keys(PREVENTION_TABLES));
    const names = new Set(rows.map(r => r.indexname));
    expect(PREVENTION_INDEXES.filter(n => !names.has(n))).toEqual([]);
    for (const [table, pk] of Object.entries(PREVENTION_TABLES)) {
      const cols = await db().raw('SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?', [table]);
      expect(cols.map(c => c.column_name).sort()).toEqual([pk, 'created_at', 'data', 'updated_at'].sort());
    }
  });

  it('every event was ingested once and scored with the active weights; prevention handled every scored event without a failure', () => {
    expect(plan.skipped).toEqual([]);
    expect(ingested.length).toBe(plan.events.length);
    expect(new Set(ingested.map(e => e.eventId)).size).toBe(plan.events.length);
    const scored = ingested.filter(e => e.score);
    expect(scored.length).toBeGreaterThan(50);
    for (const e of scored) expect(e.score.weightsVersion).toBe(ATO_WEIGHTS.version);
    expect(ing.status()).toMatchObject({ ingested: plan.events.length, failed: 0, preventionFailed: 0 });
    const s = prevention.status();
    console.log(`[ato-2] ${RUN_ID}: prevention ${JSON.stringify(s)}`);
    expect(s).toMatchObject({ posture: 'registry', handled: scored.length, failed: 0, flagged: 0, casesOpened: 0, applied: 0 });
    expect(prevention.queues.size).toBe(0);
  });

  it('prevention recorded would-have actions only, each with policy version, score, weights, stage and reason codes; no PII, no label vocabulary', async () => {
    const actions = await runActions();
    const byPolicy = actions.reduce((m, a) => ({ ...m, [a.policyId]: (m[a.policyId] || 0) + 1 }), {});
    console.log(`[ato-2] ${RUN_ID}: ${actions.length} would-have actions ${JSON.stringify(byPolicy)}`);
    expect(actions.length).toBeGreaterThan(0);
    expect(prevention.status().wouldHave).toBe(actions.length);
    const runEvents = new Map(ingested.map(e => [e.eventId, e]));
    for (const a of actions) {
      expect(a).toMatchObject({ mode: 'shadow', outcome: 'would_have', policyVersion: expect.any(Number), weightsVersion: ATO_WEIGHTS.version, runId: RUN_ID, simulated: true, caseId: null, holdId: null, challengeId: null });
      expect(ATO_IDS).toContain(a.policyId);
      expect(a.policyVersion).toBe(registry.get(a.policyId).version);
      expect(typeof a.score).toBe('number');
      expect(typeof a.killChainStage).toBe('string');
      expect(Array.isArray(a.reasonCodes) && a.reasonCodes.length > 0).toBe(true);
      expect(a.reasonCodes.filter(c => FALLBACK_REASONS.includes(c))).toEqual([]);   // the mode came from the registry, kill switch read and off
      expect(runEvents.get(a.eventId)?.[ACCOUNT_FIELD]).toBe(a[ACCOUNT_FIELD]);
      if (!PAID) expect(a.agentReview).toBeNull();
    }
    const json = JSON.stringify(actions);
    expect(secretsIn(json)).toEqual([]);
    expect(json).not.toMatch(/@example\.test|btok_/);
    expect(json).not.toMatch(LABEL_VOCAB);
    // a takeover's payout (grey or high once its chain reached CASHOUT) was a would-have payout hold
    const takeovers = takeoverSellers();
    expect(actions.some(a => a.policyId === ATO_POLICY_IDS.PAYOUT_HOLD && takeovers.has(a[ACCOUNT_FIELD]))).toBe(true);
  });

  it('kill chains: written for the run; per-seller serial processing lost no update; a takeover reached cash-out setup or beyond', async () => {
    const chains = await runChains();
    expect(chains.length).toBeGreaterThan(0);
    const bySeller = new Map(chains.map(c => [c[ACCOUNT_FIELD], c]));
    expect(bySeller.size).toBe(chains.length);   // one row per seller
    // Lower bound independent of the raw features (never stored): every scored stage event (change, bank, payout) and
    // every grey/high login must be a hit of its seller's chain. A lost read-modify-write (two events of one seller
    // processed concurrently) would drop one. The 6-day history sits inside the 7-day window.
    const expected = new Map();
    for (const e of ingested.filter(x => x.score)) {
      if (!STAGE_OF_TYPE[e.type] && !(e.type === 'LOGIN_SUCCESS' && RISKY.has(e.score.band))) continue;
      if (!expected.has(e[ACCOUNT_FIELD])) expected.set(e[ACCOUNT_FIELD], new Set());
      expected.get(e[ACCOUNT_FIELD]).add(e.eventId);
    }
    expect(expected.size).toBeGreaterThan(0);
    let checked = 0;
    for (const [sellerId, ids] of expected) {
      if (ids.size > MAX_CHAIN_HITS) continue;
      const chain = bySeller.get(sellerId);
      expect(chain, `chain for ${sellerId}`).toBeTruthy();
      const hits = new Set(chain.hits.map(h => h.eventId));
      expect([...ids].filter(id => !hits.has(id))).toEqual([]);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
    const takeovers = takeoverSellers();
    const reached = chains.filter(c => takeovers.has(c[ACCOUNT_FIELD])).map(c => c.stage);
    console.log(`[ato-2] chains ${chains.length} (lost-update check on ${checked} sellers); takeover stages ${JSON.stringify(reached)}`);
    expect(reached.some(s => s === 'CASHOUT_SETUP' || s === 'CASHOUT')).toBe(true);
    expect(JSON.stringify(chains)).not.toMatch(LABEL_VOCAB);
    expect(secretsIn(JSON.stringify(chains))).toEqual([]);
  });

  it('nothing was applied: no challenge, hold or case; no live session, identity, journal or payout row was mutated by prevention', async () => {
    const rows = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(rows).toMatchObject({ step_up_challenges: 0, ato_payout_holds: 0 });
    expect(await countTables(db(), ['cases', 'payouts'])).toEqual({ cases: countsBefore.cases, payouts: countsBefore.payouts });
    const sessions = await queryAllByRun(db(), 'auth_sessions', RUN_ID);
    expect(sessions.length).toBeGreaterThan(0);
    const touched = sessions.filter(s => s.stepUpRequired !== undefined || s.stepUpChallengeId !== undefined || s.stepUpSatisfied === true || // ATO-1 ingestion writes stepUpSatisfied:false on every session (ingestion.js); only true means a step-up was applied
      ['ato_policy', 'step_up_failed'].includes(s.revokedReason));
    expect(touched.map(s => s.sessionId)).toEqual([]);
    // identities change only through the run's own change / password events (prevention has no identity write path)
    const allowedTs = new Map();
    for (const e of plan.events.filter(x => (CHANGE_TYPES.has(x.type) && x.change) || x.type === 'PASSWORD_RESET_COMPLETED')) {
      if (!allowedTs.has(e.sellerId)) allowedTs.set(e.sellerId, new Set());
      allowedTs.get(e.sellerId).add(new Date(e.ts).toISOString());
    }
    const identities = await queryAllByRun(db(), 'seller_identities', RUN_ID);
    expect(identities).toHaveLength(8);
    const provisioned = new Map(plan.identities.map(i => [i.sellerId, i.updatedAt ?? null]));
    const mutated = identities.filter(i => i.updatedAt !== undefined && i.updatedAt !== provisioned.get(i.sellerId) && !allowedTs.get(i.sellerId)?.has(new Date(i.updatedAt).toISOString()));
    expect(mutated.map(i => i.sellerId)).toEqual([]);
    const journal = await queryAllByRun(db(), 'account_change_journal', RUN_ID);
    expect(journal).toHaveLength(plan.events.filter(e => CHANGE_TYPES.has(e.type)).length);
    expect(journal.every(j => j.simulated === true && j.entryId === `JRN-${j.sourceEventId}`)).toBe(true);
  });

  it.runIf(PAID)('paid: grey-zone reviews ran under the private cap (at most 3); verdicts are codes on the action records', async () => {
    const s = reviewer.status();
    console.log(`[ato-2] reviews ${JSON.stringify(s)}`);
    expect(s.done + s.skipped).toBeGreaterThan(0);
    expect(s.done).toBeLessThanOrEqual(PAID_MAX_REVIEWS);
    // final fix (14a minor): the private cap is asserted on actual (reconciled) spend, chargedUsd, not on the reserves
    // alone (charged = reserves + any excess of the tracked ATO_DETECTION cost over them)
    expect(s.reservedUsd).toBeLessThanOrEqual(PAID_MAX_REVIEWS * REVIEW_DEFAULTS.reserveUsd + 1e-9);
    expect(s.chargedUsd).toBeGreaterThanOrEqual(s.reservedUsd);
    expect(s.chargedUsd).toBeLessThanOrEqual(PAID_CAP_USD);
    const reviewed = (await runActions()).filter(a => a.agentReview);
    expect(reviewed.length).toBeGreaterThan(0);
    for (const a of reviewed) {
      expect(a.agentReview).toMatchObject({ status: expect.stringMatching(/^(done|skipped)$/) });
      expect(Object.keys(a.agentReview).sort()).toEqual(['reason', 'status', 'verdict']);
      if (a.agentReview.verdict !== null) expect(a.agentReview.verdict).toMatch(/^[A-Z_]{1,20}$/);
      if (a.agentReview.reason !== null) expect(a.agentReview.reason).toMatch(/^[a-z0-9_]{1,64}$/);
    }
  });

  it('nothing reached the WebSocket bus: no auth:events, no SES-/AEV- ids, no run or seller ids, no identity values (M2, final fix I1)', () => {
    expect(busEvents.some(e => e.type === PROBE_TYPE)).toBe(true);
    const runSellerIds = plan.identities.map(i => i.sellerId);
    expect(runSellerIds).toHaveLength(8);
    const leaked = busEvents.filter((e) => {
      if (e.type === PROBE_TYPE) return false;
      const json = JSON.stringify(e.data ?? null);
      return e.type === 'auth:events' || e.metadata?.topic === AUTH_TOPIC || IDS_ON_BUS.test(json) || json.includes(RUN_ID) || secretsIn(json).length > 0
        || runSellerIds.some(id => json.includes(id));   // final fix I1: the run's seller ids never reach the bus either
    });
    expect(leaked.map(e => e.type)).toEqual([]);
  });

  it('safety state: the 4 ATO policies are shadow, the other 25 and every capability manifest byte-identical; controls and production tables unchanged', async () => {
    const after = await snapshotSafety(db());
    const ids = Object.keys(before.policies);
    expect(ids.filter(id => ATO_IDS.includes(id)).sort()).toEqual([...ATO_IDS].sort());
    for (const id of ATO_IDS) expect(JSON.parse(before.policies[id]).mode).toBe('shadow');
    expect(ids.filter(id => !ATO_IDS.includes(id))).toHaveLength(OTHER_POLICIES);
    if (process.env.ATO_IT_BASELINE_MODES) {   // optional: the controller's pre-ATO-2 snapshot (lines "policyId|mode")
      const baseline = parseBaselineModes(readFileSync(process.env.ATO_IT_BASELINE_MODES, 'utf8'));
      expect(JSON.parse(before.modes).filter(([id]) => !ATO_IDS.includes(id))).toEqual(baseline);
    }
    expect(after.policies).toEqual(before.policies);
    expect(after.modes).toBe(before.modes);
    expect(after.manifests).toBe(before.manifests);
    expect(after.controls).toBe(before.controls);
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
  });

  it('cleanup by runId removes every row of the run: identity tables, ground truth and the prevention tables', async () => {
    await ing.stop();   // no in-flight ingestion may re-add rows while the run is deleted
    await prevention.stop({ timeoutMs: 5000 });
    expect((await runActions()).length).toBeGreaterThan(0);
    expect((await runChains()).length).toBeGreaterThan(0);
    const result = await cleanupRun({ getDb: getDbOps, runId: RUN_ID });
    expect(result).toMatchObject({ auth_events: plan.events.length, seller_identities: 8, ato_ground_truth: plan.labels.length });
    expect(result.ato_actions).toBeGreaterThan(0);
    expect(result.kill_chain_states).toBeGreaterThan(0);
    expect(await countRunRows({ getDb: getDbOps, runId: RUN_ID })).toEqual(ZERO_ROWS);
  });
});
