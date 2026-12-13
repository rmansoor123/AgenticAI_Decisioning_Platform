// backend/services/ato/__tests__/ato-3.integration.js
/**
 * ATO-3 on the production stack: Postgres with migrations 022-024, real Kafka, real SMTP into Mailpit (127.0.0.1:1025;
 * API :8025), the gateway STOPPED (own consumer group). One simulator run (8 free sellers, 6 days of history, 30 live
 * minutes, all five campaigns) is ingested with prevention (read-only policy store, every ATO policy shadow) and the real
 * seller notifier. Two attacked sellers are recovered through the real recovery router, in-process, with a local admin
 * secret and two REAL per-reviewer tokens (rows in safety_reviewers, deleted at the end):
 *   held path: default settlement (24 h): the attack payout is case-held, the bank rollback is guarded, release + unlock;
 *   funds-lost path: settlementDelayMs 0: the attack payout settled, the bank rollback records funds_lost, then abort.
 * Audit entries go through the real sanitiser into a capture (the permanent hash-chained log is not written by a test;
 * 16b checks the live log). The open /status and /overview routes are mounted in-process on a runtime holding these
 * components. Free: no LLM path exists. Cleanup removes every row of the run (cases, labels, the risk events and
 * notifications included) and its Mailpit messages, and the suite asserts zero rows and baseline table counts.
 * This file reads ground truth (labels) to pick attacked sellers and an attacker device: it sits under __tests__/, which
 * the label wall does not scan (tests are not detection code). Recovery itself never sees labels (the simulated
 * verifier is injected, as the gateway does).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';
import { ReviewerStore } from '../../../agents/core/safety/governance/reviewer-store.js';
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { LabelStore } from '../../../agents/core/safety/label-store.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { ATO_TABLES, PREVENTION_TABLES, NOTIFICATION_TABLES } from '../tables.js';
import { createAtoIngestion } from '../ingestion.js';
import { createAtoPrevention } from '../prevention.js';
import { createAtoSecurityRouter } from '../api.js';
import { createSellerNotifier } from '../notifications/notifier.js';
import { NotificationStore } from '../notifications/store.js';
import { createMailpitClient } from '../notifications/mailpit.js';
import { createRecoveryService } from '../recovery/service.js';
import { createAtoRecoveryRouter } from '../recovery-api.js';
import { PayoutHoldStore } from '../payout-holds.js';
import { RECOVERY_CONFIG } from '../settlement.js';
import { ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { ACCOUNT_FIELD, AUTH_TOPIC } from '../constants.js';
import { planRun } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';
import { createSimulatedIdentityVerifier } from '../simulator/identity-verifier.js';
import { snapshotSafety, countTables, waitForConsumerReady, stripProductionEvidence } from './helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = parseInt(tag, 16);
const RUN_ID = `SIM-IT3-${tag}`;
const GROUP = `ato-ingestion-it3-${tag}`;
const KAFKA_GROUP = `${GROUP}-${AUTH_TOPIC.replace(/\./g, '-')}`;
const PROBE_TYPE = `ato-it3:probe-${tag}`;
const ADMIN = `it3-admin-${randomBytes(12).toString('hex')}`;   // local secret for the in-process routers (never the real admin token)
const OTHER_TABLES = ['sellers', 'ato_events', 'profile_updates', 'risk_events', 'seller_risk_profiles', 'cases', 'payouts', 'safety_labels', 'safety_reviewers'];
const LINKISH = /https?:|www\.|:\/\/|href|<a\b/i;
const IDENTITY_VALUES = /btok_|[a-z0-9._-]{3,}@example\.test|\+1-555-\d{4}/i;   // masked forms (x***@, ****1234) do not match
const IDS_ON_OPEN_ROUTES = /CASE-ATO-|NTF-|JRN-|RE-ATO-FL-|HLD-|ACT-|SES-|AEV-/;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
let streaming, ing, kafkaConsumer, prevention, notifier, mail, plan, labels, before, countsBefore, server, base, reviewerStore, audit, unsubscribe;
const tokens = {};
const reviewerIds = [];
const busEvents = [];
const readOnly = () => { const live = createDbPolicyStore(getDbOps); return { loadAll: live.loadAll, load: live.load, save: async () => { throw new Error('read-only policy store (ATO-3 integration never writes policies)'); } }; };
const call = async (path, { method = 'POST', reviewer = null, admin = true, body } = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(admin ? { 'x-safety-admin-token': ADMIN } : {}), ...(reviewer ? { 'x-safety-reviewer-token': reviewer } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  return { status: res.status, body: await res.json() };
};

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('ato-3.integration requires DB_BACKEND=postgres');
  for (const t of [...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES), ...Object.keys(NOTIFICATION_TABLES)]) await db().count(t);   // throws if 022-024 missing
  mail = createMailpitClient();
  try { await mail.search('tag:ato-it3-probe'); } catch (err) { throw new Error(`Mailpit API unreachable (docker compose up -d mailpit): ${err.code || err.name}`); }
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  const registry = new PolicyRegistry({ store: readOnly() });
  await registry.init();
  for (const id of Object.values(ATO_POLICY_IDS)) if (registry.get(id)?.mode !== 'shadow') throw new Error(`${id} must exist in shadow: boot the gateway once on this branch, then stop it`);
  reviewerStore = new ReviewerStore({ getDb: getDbOps, audit: null });
  for (const k of ['a', 'b']) {
    const id = `it3${k}-${tag}`;
    tokens[k] = (await reviewerStore.add({ reviewerId: id, actor: 'ato-3-integration' })).token;
    reviewerIds.push(id);
  }
  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('ato-3.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  unsubscribe = getEventBus().subscribe('*', (event) => { busEvents.push(event); });
  getEventBus().publish(PROBE_TYPE, { probe: tag });   // proves the subscription sees events (the leak check is not vacuous)
  notifier = await createSellerNotifier({ getDb: getDbOps, env: process.env, log: (m) => console.warn(m) });
  ing = createAtoIngestion({ getDb: getDbOps, groupId: GROUP, log: (m) => console.warn(m) });
  prevention = createAtoPrevention({ getDb: getDbOps, getRegistry: () => registry, getAudit: () => null, notifier, log: (m) => console.warn(m) });
  ing.setPrevention(prevention);
  ing.setNotifier(notifier);
  await ing.start({ streaming });
  await waitForConsumerReady(ing, KAFKA_GROUP);
  kafkaConsumer = ing.group._kafkaConsumer;   // kept for afterAll: stop() releases the group handle
  const sellers = await selectSellers({ getDb: getDbOps, count: 8, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, sellers, anchorMs: Math.floor(Date.now() / 60000) * 60000, minutes: 30, historyDays: 6 });
  await writeRun({ plan, getDb: getDbOps, produce: (t, k, v) => streaming.produce(t, k, v) });
  const events = new EventStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD });
  const end = Date.now() + 240000;
  let ingested = [];
  do {
    ingested = await events.listByRun(RUN_ID, plan.events.length + 10);
    if (ingested.length >= plan.events.length) break;
    await sleep(1000);
  } while (Date.now() < end);
  if (ingested.length < plan.events.length) throw new Error(`ingested ${ingested.length}/${plan.events.length}`);
  const settle = Date.now() + 60000;   // prevention runs after the commit marker on per-seller queues
  while (Date.now() < settle && prevention.queues.size > 0) await sleep(1000);
  await sleep(2000);
  labels = await new GroundTruthStore({ getDb: getDbOps }).listByRun(RUN_ID);
  audit = { events: [], record: (e) => { audit.events.push(sanitizeAuditEvent(e)); } };
  const labelStore = new LabelStore({ getDb: getDbOps });
  const verifier = createSimulatedIdentityVerifier({ getDb: getDbOps, seed: SEED });
  const svc = (config) => createRecoveryService({ getDb: getDbOps, notifier, verifier, getAudit: () => audit, getLabelStore: () => labelStore, config, log: (m) => console.warn(m) });
  const held = svc(RECOVERY_CONFIG);
  const lost = svc({ ...RECOVERY_CONFIG, settlementDelayMs: 0 });
  const gate = { adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }) };
  const runtime = {
    ingestion: ing, ingestionStatus: { enabled: true, reason: null }, prevention, preventionStatus: { enabled: true, reason: null },
    notifier, notificationsStatus: { enabled: true, reason: null }, recovery: held, recoveryStatus: { enabled: true, reason: null, verifier: 'simulated' }
  };
  const app = express();
  app.use(express.json());
  app.use('/held', createAtoRecoveryRouter({ getRecovery: () => held, getReviewerStore: () => reviewerStore, ...gate }));
  app.use('/lost', createAtoRecoveryRouter({ getRecovery: () => lost, getReviewerStore: () => reviewerStore, ...gate }));
  app.use('/sec', createAtoSecurityRouter({ getDb: getDbOps, getRuntime: () => runtime, getRegistry: () => registry, adminRead: gate.adminRead }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
}, 600000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[ato-3 cleanup] ${what} failed:`, String(err?.code || err?.message || err).slice(0, 200));
  try { unsubscribe?.(); } catch (err) { warn('unsubscribe')(err); }
  try { server?.close(); } catch (err) { warn('server')(err); }
  try { await ing?.stop(); } catch (err) { warn('ingestion stop')(err); }
  try { await prevention?.stop({ timeoutMs: 5000 }); } catch (err) { warn('prevention stop')(err); }
  try { await notifier?.drain({ timeoutMs: 10000 }); notifier?.stop(); } catch (err) { warn('notifier stop')(err); }
  try {
    if (kafkaConsumer) await kafkaConsumer.disconnect();
    if (streaming?.admin?.deleteGroups) await streaming.admin.deleteGroups([KAFKA_GROUP]);
  } catch (err) { warn('kafka consumer group')(err); }
  try {   // safety net: the last test cleans up and asserts; this only acts if it did not
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    if (Object.values(left).some(n => n > 0)) { await cleanupRun({ getDb: getDbOps, runId: RUN_ID, mailbox: mail }); console.warn(`[ato-3 cleanup] safety-net cleanup of ${RUN_ID}`); }
  } catch (err) { warn('run cleanup')(err); }
  for (const id of reviewerIds) { try { await db().delete('safety_reviewers', 'reviewer_id', id); } catch (err) { warn('reviewer')(err); } }
});

/** Takeover labels with a bank change and a payout, sellers with the most action records first (so the labels test has
 *  evidence to label; the test reads ground truth, detection code never does). */
async function attackedSellers() {
  const typeOf = new Map(plan.events.map(e => [e.eventId, e.type]));
  const withBank = labels.filter(l => l.attackType !== 'credential_stuffing').filter(l => { const t = new Set(l.eventIds.map(id => typeOf.get(id))); return t.has('BANK_CHANGED') && t.has('PAYOUT_REQUESTED'); });
  const counted = await Promise.all(withBank.map(async l => ({ l, n: (await db().query('ato_actions', "data->>'sellerId' = ?", [l.sellerId], 1000)).length })));
  const seen = new Set();
  return counted.sort((a, b) => b.n - a.n).map(x => x.l).filter(l => (seen.has(l.sellerId) ? false : seen.add(l.sellerId)));
}
const reverifyUntilPassed = async (prefix, caseId) => {
  let r;
  for (let i = 0; i < 4; i++) {
    r = await call(`${prefix}/cases/${caseId}/reverify`, { reviewer: tokens.a });   // no claimant device: the owner's roll
    expect(r.status).toBe(200);
    if (r.body.data.step === 'REVERIFIED') return r;
  }
  return r;
};
/** An attacker device of the seller's label that the seller's device table knows (the claimant device must resolve by
 *  prefix); a SIM-swap phone change via support carries no device, a failed login may not register one. null if none. */
async function attackerDeviceOf(sellerId) {
  const label = labels.find(l => l.sellerId === sellerId && l.attackType !== 'credential_stuffing');
  if (!label) return null;
  const known = new Set((await db().query('auth_devices', "data->>'sellerId' = ?", [sellerId], 5000)).map(data).filter(d => d?.sellerId === sellerId).map(d => d.deviceId));
  for (const id of label.eventIds) { const d = data(await db().getById('auth_events', 'event_id', id))?.deviceId ?? null; if (d && known.has(d)) return d; }
  return null;
}
let s1, s2, s1Device, case1, case2, originals1, rollbackIds1;
/** Later tests depend on the precondition test and the held / funds-lost paths: fail with a clear message, not a TypeError. */
const need = (what, ...values) => { if (values.some(v => v === undefined || v === null)) throw new Error(`precondition failed: ${what} (an earlier test of this suite did not complete)`); };

describe('ATO-3 on the real stack (recovery + notifications)', () => {
  it('the run has at least two account-takeover sellers with a bank change and a payout; s1 has a registered attacker device', async () => {
    const list = await attackedSellers();
    console.log(`[ato-3] ${RUN_ID}: ${plan.events.length} events, ${labels.length} labels, ${list.length} takeover sellers with bank + payout`);
    expect(list.length).toBeGreaterThanOrEqual(2);
    // Deterministic: the first seller (in attackedSellers order) whose attacker device is registered in auth_devices.
    for (const l of list) { const d = await attackerDeviceOf(l.sellerId); if (d) { s1 = l.sellerId; s1Device = d; break; } }
    if (!s1) throw new Error(`no takeover seller of ${RUN_ID} has an attacker device registered in auth_devices (the claimant-failure check needs one); rerun with another seed`);
    s2 = list.find(l => l.sellerId !== s1).sellerId;
    expect(s1).not.toBe(s2);
  });

  it('held path: freeze, attacker re-verify fails, owner passes, reset, guarded bank rollback, release, guarded unlock', async () => {
    need('s1 with an attacker device', s1, s1Device);
    const label = labels.find(l => l.sellerId === s1 && l.attackType !== 'credential_stuffing');
    const attackerDevice = s1Device;
    expect((await call('/held/cases', { body: { sellerId: s1 } })).status).toBe(401);                                // admin token alone is no reviewer
    expect((await call('/held/cases', { admin: false, reviewer: tokens.a, body: { sellerId: s1 } })).status).toBe(401); // a reviewer without the admin token
    let r = await call('/held/cases', { reviewer: tokens.a, body: { sellerId: s1 } });
    expect(r.status).toBe(201);
    case1 = r.body.data.caseId;
    r = await call(`/held/cases/${case1}/freeze`, { reviewer: tokens.a });
    expect(r.body.data).toMatchObject({ step: 'FROZEN', status: 'IN_REVIEW' });
    expect(data(await db().getById('seller_identities', 'seller_id', s1)).state).toBe('RECOVERING');
    expect((await db().query('auth_sessions', "data->>'sellerId' = ?", [s1], 5000)).map(data).filter(x => x.sellerId === s1 && x.status === 'ACTIVE')).toEqual([]);
    const caseHolds = await new PayoutHoldStore({ getDb: getDbOps }).listByCase(case1);
    expect(caseHolds.length).toBeGreaterThan(0);
    expect(caseHolds.every(h => h.status === 'HELD' && h.caseBound === true)).toBe(true);
    expect((await call(`/held/cases/${case1}/reset`, { reviewer: tokens.a })).status).toBe(409);                    // reset before re-verify
    r = await call(`/held/cases/${case1}/reverify`, { reviewer: tokens.a, body: { claimantDevice: attackerDevice.slice(0, 12) } });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ step: 'FROZEN', reverify: { outcome: 'failed', reason: 'claimant_not_verified' } });
    r = await reverifyUntilPassed('/held', case1);
    expect(r.body.data.step).toBe('REVERIFIED');
    expect((await call(`/held/cases/${case1}/reset`, { reviewer: tokens.a })).body.data.step).toBe('RESET');
    const groups = (await call(`/held/cases/${case1}/rollback-candidates`, { method: 'GET' })).body.data.groups;
    expect(JSON.stringify(groups)).not.toMatch(IDENTITY_VALUES);
    const entries = groups.flatMap(g => g.entries).filter(e => !e.compensated);
    const bankEventId = label.eventIds.find(id => plan.events.find(e => e.eventId === id)?.type === 'BANK_CHANGED');
    expect(entries.map(e => e.entryId)).toContain(`JRN-${bankEventId}`);
    originals1 = JSON.stringify((await db().query('account_change_journal', "data->>'sellerId' = ?", [s1], 5000)).map(data).filter(e => !e.compensates).sort((a, b) => a.entryId.localeCompare(b.entryId)));
    // Release refuses while any in-window bank change is uncompensated (and until the bank on file is the windowStart
    // bank); rollback is all or nothing per field: every window entry is rolled back.
    rollbackIds1 = entries.map(e => e.entryId);
    expect((await call(`/held/cases/${case1}/release`, { reviewer: tokens.a })).status).toBe(409);                  // release before rollback
    expect((await call(`/held/cases/${case1}/rollback`, { reviewer: tokens.a, body: { entryIds: rollbackIds1 } })).body).toEqual({ success: false, error: 'second_reviewer_required' });
    r = await call(`/held/cases/${case1}/rollback`, { reviewer: tokens.b, body: { entryIds: rollbackIds1 } });
    expect(r.body.data).toMatchObject({ step: 'ROLLED_BACK', rollback: { bank: true } });
    expect((await call(`/held/cases/${case1}/rollback`, { reviewer: tokens.b, body: { entryIds: rollbackIds1 } })).status).toBe(409);
    r = await call(`/held/cases/${case1}/release`, { reviewer: tokens.a });
    expect(r.status).toBe(200);
    expect(r.body.data.step).toBe('RELEASED');
    const idt = data(await db().getById('seller_identities', 'seller_id', s1));
    const released = await new PayoutHoldStore({ getDb: getDbOps }).listByCase(case1);
    expect(released.length).toBe(caseHolds.length);
    expect(released.every(h => h.status === 'RELEASED' && h.releasedToLast4 === idt.bank.last4)).toBe(true);
    expect((await call(`/held/cases/${case1}/unlock`, { reviewer: tokens.a })).body.error).toBe('second_reviewer_required');
    expect((await call(`/held/cases/${case1}/unlock`)).status).toBe(401);                                            // admin token alone
    r = await call(`/held/cases/${case1}/unlock`, { reviewer: tokens.b });
    expect(r.body.data).toMatchObject({ status: 'RESOLVED', step: 'UNLOCKED', outcome: 'recovered' });
    const after = data(await db().getById('seller_identities', 'seller_id', s1));
    expect(after.state).toBe('ACTIVE');
    // I4: the rollback (every window entry, MFA changes included) never re-enabled MFA or undid the reset
    expect(after.mfa.enabled).toBe(false);
    expect(after.passwordResetRequired).toBe(true);
    expect(Math.abs(Date.parse(after.watchUntil) - (Date.now() + RECOVERY_CONFIG.watchDays * 86400000))).toBeLessThan(5 * 60000);
  });

  it('the journal stayed append-only: originals unchanged, every compensation points at one of them', async () => {
    need('the held path', s1, case1, originals1, rollbackIds1);
    const all = (await db().query('account_change_journal', "data->>'sellerId' = ?", [s1], 5000)).map(data);
    expect(JSON.stringify(all.filter(e => !e.compensates).sort((a, b) => a.entryId.localeCompare(b.entryId)))).toBe(originals1);
    const comps = all.filter(e => e.compensates && e.caseId === case1);
    expect(comps.length).toBe(rollbackIds1.length);
    expect(comps.map(c => c.compensates).sort()).toEqual([...rollbackIds1].sort());
    const ids = new Set(all.map(e => e.entryId));
    for (const c of comps) expect(ids.has(c.compensates) && c.actor === 'analyst' && c.simulated === true && /^JRN-RB-/.test(c.entryId)).toBe(true);
  });

  it('funds-lost path: the settled attack payout under the rolled-back bank becomes funds_lost with one FUNDS_LOST risk event; abort keeps the account protected', async () => {
    need('s2', s2);
    let r = await call('/lost/cases', { reviewer: tokens.a, body: { sellerId: s2 } });
    expect(r.status).toBe(201);
    case2 = r.body.data.caseId;
    expect((await call(`/lost/cases/${case2}/freeze`, { reviewer: tokens.a })).body.data.step).toBe('FROZEN');
    expect((await reverifyUntilPassed('/lost', case2)).body.data.step).toBe('REVERIFIED');
    expect((await call(`/lost/cases/${case2}/reset`, { reviewer: tokens.a })).body.data.step).toBe('RESET');
    const groups = (await call(`/lost/cases/${case2}/rollback-candidates`, { method: 'GET' })).body.data.groups;
    const bank = groups.flatMap(g => g.entries).filter(e => e.field === 'bank' && !e.compensated);
    expect(bank.some(e => e.funds?.settledCount > 0)).toBe(true);
    r = await call(`/lost/cases/${case2}/rollback`, { reviewer: tokens.b, body: { entryIds: bank.map(e => e.entryId) } });
    expect(r.body.data).toMatchObject({ step: 'ROLLED_BACK', rollback: { bank: true } });
    const fl = r.body.data.fundsLost;
    expect(fl.amountUsd).toBeGreaterThan(0);
    const re = data(await db().getById('risk_events', 'event_id', fl.riskEventId));
    console.log(`[ato-3] funds lost $${fl.amountUsd} (${fl.payouts} payout(s)); risk event ${fl.riskEventId}`);
    expect(re).toMatchObject({ domain: 'ato', eventType: 'FUNDS_LOST', sellerId: s2, runId: RUN_ID, simulated: true });
    expect(Object.keys(re.metadata).sort()).toEqual(['amountUsd', 'caseId', 'currency', 'journalEntryIds', 'payoutEventIds']);
    expect(re.metadata).toMatchObject({ caseId: case2, amountUsd: fl.amountUsd, currency: 'USD' });
    expect(JSON.stringify(re)).not.toMatch(IDENTITY_VALUES);
    r = await call(`/lost/cases/${case2}/close`, { reviewer: tokens.a, body: { outcome: 'aborted', reasonCode: 'owner_unreachable' } });
    expect(r.body.data).toMatchObject({ status: 'RESOLVED', step: 'CLOSED', outcome: 'aborted' });
    // Abort keeps the account RECOVERING and the case's holds HELD and bound (none here: every payout settled).
    expect(data(await db().getById('seller_identities', 'seller_id', s2)).state).toBe('RECOVERING');
    expect((await new PayoutHoldStore({ getDb: getDbOps }).listByCase(case2)).filter(h => h.status !== 'HELD' || h.caseBound !== true)).toEqual([]);
  });

  it('F-S5: every FUNDS_LOST row of the run matches a rolled-back bank entry of its case with settled payouts', async () => {
    need('the held and funds-lost paths', case1, case2);
    const rows = (await queryAllByRun(db(), 'risk_events', RUN_ID)).filter(e => e.eventType === 'FUNDS_LOST');
    console.log(`[ato-3] FUNDS_LOST rows ${rows.length}: ${JSON.stringify(rows.map(e => ({ caseId: e.metadata.caseId, amountUsd: e.metadata.amountUsd, payouts: e.metadata.payoutEventIds.length })))}`);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.some(e => e.metadata.caseId === case2)).toBe(true);
    for (const e of rows) {
      expect([case1, case2]).toContain(e.metadata.caseId);
      const c = data(await db().getById('cases', 'case_id', e.metadata.caseId));
      expect(c.recovery.fundsLost.riskEventId).toBe(e.eventId);
      for (const id of e.metadata.journalEntryIds) {
        expect(c.recovery.rollback.entryIds).toContain(id);
        expect(data(await db().getById('account_change_journal', 'entry_id', id)).field).toBe('bank');
      }
      const settled = new Map((c.recovery.freeze.payouts || []).filter(p => p.status === 'settled').map(p => [p.eventId, p]));
      expect(e.metadata.payoutEventIds.length).toBeGreaterThan(0);
      for (const id of e.metadata.payoutEventIds) expect(settled.has(id)).toBe(true);
      const sum = Math.round(e.metadata.payoutEventIds.reduce((s, id) => s + (settled.get(id).amount || 0), 0) * 100) / 100;
      expect(e.metadata.amountUsd).toBe(sum);
    }
  });

  it('the recovered case labelled the action records of the rolled-back sessions in the window (analyst outcome, run-tagged, source ato_recovery)', async () => {
    need('the held path', s1, case1);
    const c = data(await db().getById('cases', 'case_id', case1));
    const sessions = new Set(c.recovery.rollback.sessionIds || []);
    const expected = (await db().query('ato_actions', "data->>'sellerId' = ?", [s1], 5000)).map(data)
      .filter(a => a.sellerId === s1 && a.ts >= c.recovery.windowStart && a.ts <= c.recovery.windowEnd && a.sessionId && sessions.has(a.sessionId));
    const ls = (await db().query('safety_labels', "data->>'caseId' = ?", [case1], 5000)).map(data);
    console.log(`[ato-3] labels ${ls.length} for ${expected.length} action records of ${sessions.size} rolled-back session(s)`);
    expect(c.recovery.labels).toMatchObject({ status: 'written', count: ls.length });
    expect(ls.length).toBeGreaterThan(0);
    expect(ls.length).toBe(expected.length);
    expect(ls.map(l => l.verdictId).sort()).toEqual(expected.map(a => a.actionId).sort());
    for (const l of ls) expect(l).toMatchObject({ source: 'ato_recovery', label: 'violation', predicted: true, runId: RUN_ID, simulated: true, caseId: case1, verdictId: expect.stringMatching(/^ACT-/), policyId: expect.stringMatching(/^TS-ATO-/) });
  });

  it('every step was audited through the real sanitiser, with no identity values', () => {
    need('the held and funds-lost paths', case1, case2);
    const steps = audit.events.filter(e => e.type === 'account_security.recovery_step' && e.refs[0] === case1).map(e => e.summary.action);
    expect([...new Set(steps)]).toEqual(['open', 'freeze', 'reverify', 'reset', 'rollback', 'release', 'unlock']);
    expect(audit.events.filter(e => e.type === 'account_security.funds_lost' && e.refs[0] === case2)).toHaveLength(1);
    expect(audit.events.filter(e => e.type === 'account_security.payout_hold_changed').length).toBeGreaterThan(0);
    expect(JSON.stringify(audit.events)).not.toMatch(IDENTITY_VALUES);
  });

  it('open /status and /overview: notification and recovery counters, the aborted account counted, no ids or identity values', async () => {
    const st = await call('/sec/status', { method: 'GET', admin: false });
    const ov = await call('/sec/overview?hours=24', { method: 'GET', admin: false });
    expect(st.status).toBe(200);
    expect(ov.status).toBe(200);
    console.log(`[ato-3] /status.notifications ${JSON.stringify(st.body.data.notifications)}; /status.recovery ${JSON.stringify(st.body.data.recovery)}; /overview.recovery ${JSON.stringify(ov.body.data.recovery)}`);
    expect(st.body.data.notifications).toMatchObject({ enabled: true });
    expect(st.body.data.notifications.sent).toBeGreaterThan(0);
    expect(st.body.data.recovery).toMatchObject({ enabled: true, verifier: 'simulated' });
    expect(st.body.data.recovery.transitions).toBeGreaterThan(0);
    expect(st.body.data.recovery.recoveringWithoutCase).toBeGreaterThanOrEqual(1);   // s2, left frozen by the abort
    expect(ov.body.data.recovery.resolved.recovered).toBeGreaterThanOrEqual(1);
    expect(ov.body.data.recovery.resolved.aborted).toBeGreaterThanOrEqual(1);
    expect(ov.body.data.recovery.fundsLostCases).toBeGreaterThanOrEqual(1);
    const runSellerIds = plan.identities.map(i => i.sellerId);
    for (const json of [JSON.stringify(st.body), JSON.stringify(ov.body)]) {
      expect(json).not.toMatch(IDS_ON_OPEN_ROUTES);
      expect(json).not.toMatch(IDENTITY_VALUES);
      expect(json.includes(RUN_ID)).toBe(false);
      expect(runSellerIds.filter(id => json.includes(id))).toEqual([]);
    }
  });

  it('notifications: every row SENT to @example.test; Mailpit holds the run\'s messages with no links or secrets', async () => {
    expect(await notifier.drain({ timeoutMs: 120000 })).toBe('drained');
    await sleep(1000);
    const rows = await new NotificationStore({ getDb: getDbOps }).listByRun(RUN_ID);
    console.log(`[ato-3] notifications ${rows.length}: ${JSON.stringify(rows.reduce((m, r) => ({ ...m, [`${r.kind}:${r.status}`]: (m[`${r.kind}:${r.status}`] || 0) + 1 }), {}))}; notifier ${JSON.stringify(notifier.status())}`);
    expect(rows.filter(r => r.status !== 'SENT').map(r => `${r.kind}:${r.status}:${r.lastErrorCode}`)).toEqual([]);
    for (const k of ['account_locked', 'recovery_step', 'recovery_complete']) expect(rows.some(r => r.kind === k)).toBe(true);
    expect(rows.every(r => /@example\.test$/i.test(r.recipient))).toBe(true);
    need('the held path', s1, case1);
    expect(rows.filter(r => r.caseId === case1).length).toBeGreaterThan(0);
    // F-S3 end to end (final fix Minor 10): the attacker's addresses are @example.test too, so check the exact recipient of
    // the pre-rollback mail of case1: the before of the earliest in-window email entry (the pre-takeover address).
    const c1 = data(await db().getById('cases', 'case_id', case1));
    const emailEntries = (await db().query('account_change_journal', "data->>'sellerId' = ?", [s1], 5000)).map(data)
      .filter(e => e.sellerId === s1 && e.field === 'email' && !e.compensates && (e.actor === 'seller' || e.actor === 'system') && e.ts >= c1.recovery.windowStart && e.ts <= c1.recovery.windowEnd)
      .sort((a, b) => a.ts.localeCompare(b.ts) || a.entryId.localeCompare(b.entryId));
    const preTakeover = String(emailEntries.length ? emailEntries[0].before : data(await db().getById('seller_identities', 'seller_id', s1)).email).trim().toLowerCase();
    const preRollback = rows.filter(r => r.caseId === case1 && (r.sourceRef === `${case1}:freeze` || r.sourceRef === `${case1}:reset` || String(r.sourceRef).startsWith(`${case1}:reverify:`)));
    console.log(`[ato-3] case1 pre-rollback notifications ${preRollback.length} (${emailEntries.length} in-window email change(s))`);
    expect(preRollback.some(r => r.kind === 'account_locked')).toBe(true);
    expect(preRollback.filter(r => r.kind === 'recovery_step').length).toBeGreaterThanOrEqual(2);   // re-verify(s) + reset
    for (const r of preRollback) expect(r.recipient).toBe(preTakeover);
    const msgs = await mail.searchRun(RUN_ID);
    expect(msgs.length).toBeGreaterThanOrEqual(Math.min(rows.length, 500));
    for (const m of msgs) {   // every message of the run, not a sample
      const full = await mail.getMessage(m.ID);
      expect(String(full.Text)).not.toMatch(LINKISH);
      expect(String(full.Text)).not.toMatch(IDENTITY_VALUES);
      for (const to of full.To || []) expect(to.Address).toMatch(/@example\.test$/i);
    }
  });

  it('nothing reached the WebSocket bus: no auth:events, no run, case, notification, compensation or funds-lost ids', () => {
    expect(busEvents.some(e => e.type === PROBE_TYPE)).toBe(true);
    const leaked = busEvents.filter((e) => {
      if (e.type === PROBE_TYPE) return false;
      const s = JSON.stringify(e.data ?? '');
      return e.type === 'auth:events' || e.metadata?.topic === AUTH_TOPIC || s.includes(RUN_ID) || /CASE-ATO-|NTF-|JRN-RB-|RE-ATO-FL-/.test(s) || IDENTITY_VALUES.test(s);
    });
    expect(leaked.map(e => e.type)).toEqual([]);
  });

  it('no policy, containment or control change (TS-ATO rows compared without metrics.production; modes byte-identical)', async () => {
    const after = await snapshotSafety(db());
    expect(after.modes).toBe(before.modes);
    expect(stripProductionEvidence(after.policies)).toEqual(stripProductionEvidence(before.policies));
    expect(after.manifests).toBe(before.manifests);
    expect(after.controls).toBe(before.controls);
  });

  it('cleanup removes every row of the run and its Mailpit messages; the reviewers go; production tables are back to baseline', async () => {
    server.close();
    await ing.stop();
    await prevention.stop({ timeoutMs: 5000 });
    await notifier.drain({ timeoutMs: 30000 });
    notifier.stop();
    const res = await cleanupRun({ getDb: getDbOps, runId: RUN_ID, mailbox: mail });
    console.log(`[ato-3] cleanup ${JSON.stringify(res)}`);
    expect(res.mailpit).toMatchObject({ error: null });
    expect(res.mailpit.deleted).toBeGreaterThan(0);
    expect(res.cases).toBe(2);
    expect(res.risk_events).toBeGreaterThanOrEqual(1);   // F-S5: the held path may record funds_lost too (settled history payouts)
    expect(res.safety_labels).toBeGreaterThan(0);
    expect(res.seller_notifications).toBeGreaterThan(0);
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(Object.entries(left).filter(([, n]) => n > 0)).toEqual([]);
    expect(await mail.searchRun(RUN_ID)).toEqual([]);
    for (const id of reviewerIds) await db().delete('safety_reviewers', 'reviewer_id', id);
    reviewerIds.length = 0;
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
  });
});
