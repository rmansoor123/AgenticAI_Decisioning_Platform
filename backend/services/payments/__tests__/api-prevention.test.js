// Plan P2 ruling 21 (R7): open routes carry counts and codes only (no checkout, action or hold id, no hold target); the
// admin Checkouts route shows each checkout's actions masked; prevention errors degrade to null, never a 500.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsPrevention } from '../prevention.js';
import { PaymentsGreyReviewer, REVIEW_DEFAULTS } from '../review.js';
import { PAYMENTS_POLICIES } from '../policies/payments-pack.js';
import { createPaymentsRiskRouter } from '../api.js';
import { PREVENTION_STATUS_KEYS, PREVENTION_STATUS_WITHHELD, REVIEW_STATUS_KEYS, INGESTION_STATUS_KEYS } from '../status-view.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC } from '../constants.js';
import { checkoutEvent, issuerEvent, TEST_KEY } from './helpers/events.js';
import { ACTIONS_V1 } from './helpers/actions-v1.js';
import { readFileSync } from 'fs';

const TOKEN = 'test-admin-token';
const NOW = Date.parse('2026-12-10T12:30:00.000Z');
const LEAK = /CHK-|BYR-|ctok_|cfp_|adr_|dvk_|ipk_|100\.72\.|dfp_|990001|SLR-|PAC-|PHD-|PSIM-|targetRef/;
const registry = { get: (id) => PAYMENTS_POLICIES.find(p => p.policyId === id) ?? null };
let server, base, db, runtime;

beforeAll(async () => {
  db = fakeQueryDb();
  const scorer = { weights: {}, score: async () => ({ value: 45, band: 'grey', floors: [], factors: [], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [], truncated: [], computedMs: 1, raw: { device_cards_h24: 7 }, signal: {} }) };
  const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, scorer, linkage: null, riskEventsEnabled: false, log: () => {}, clock: () => NOW });
  const reviewer = new PaymentsGreyReviewer({ getAgent: async () => null, buildContext: async () => null, budget: { canSpend: async () => true, record: async () => {} }, limiter: { tryAcquire: () => true }, enabled: false, config: REVIEW_DEFAULTS, log: () => {} });
  const prevention = createPaymentsPrevention({ getDb: () => db, getRegistry: () => registry, getControls: () => ({ isKillSwitchOn: () => false }), reviewer, config: ACTIONS_V1, log: () => {} });
  ing.setPrevention(prevention);
  for (let i = 1; i <= 3; i++) {
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: `PCE-TEST-00000${i}`, checkoutId: `CHK-TEST-00000${i}`, ts: `2026-12-10T12:0${i}:00.000Z` }));
    await ing.ingest(ISSUER_TOPIC, issuerEvent({ eventId: `PIE-TEST-00000${i}`, checkoutId: `CHK-TEST-00000${i}`, ts: `2026-12-10T12:0${i}:02.000Z` }));
  }
  // the disabled reviewer settles each grey checkout at once as skipped (disabled_by_env); let those writes land, then give
  // checkout 1 a stored BLOCK result (raised) so the overview and the admin view have one of each
  await prevention.drain({ timeoutMs: 2000 });   // final fix I1: ingestion waited for admission only
  await new Promise(r => setTimeout(r, 20));
  await db.insert('pay_scores', 'checkout_id', 'CHK-TEST-000001', { ...(await prevention.scores.get('CHK-TEST-000001')), agent: { version: 'pay-grey-review-v1', agentId: 'PAYMENT_RISK', status: 'done', verdict: 'BLOCK', reason: null, band: 'high', raised: true, reviewedAt: '2026-12-10T12:01:30.000Z' } });
  runtime = { ingestionStatus: { enabled: true, reason: null }, ingestion: ing, preventionStatus: { enabled: true, reason: null }, prevention, reviewStatus: { enabled: false, reason: 'disabled_by_env' } };
  const admin = requireSafetyAdminRead({ getToken: () => TOKEN });
  const app = express();
  app.use('/p', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => runtime, getRegistry: () => registry, adminRead: admin, now: () => NOW }));
  const no027 = { ...db, query: async (t, ...a) => { if (t === 'pay_actions' || t === 'pay_holds') throw Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' }); return db.query(t, ...a); } };
  app.use('/no027', createPaymentsRiskRouter({ getDb: () => no027, getRuntime: () => runtime, getRegistry: () => registry, adminRead: admin, now: () => NOW }));
  const broken = { ...db, query: async (t, ...a) => { if (t === 'pay_actions') throw Object.assign(new Error('boom CHK-TEST-000001'), { code: 'ECONNRESET' }); return db.query(t, ...a); } };
  app.use('/broken', createPaymentsRiskRouter({ getDb: () => broken, getRuntime: () => runtime, getRegistry: () => { throw new Error('x'); }, adminRead: admin, now: () => NOW }));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server?.close());
const get = (path, token) => fetch(`${base}${path}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));

describe('status', () => {
  it('prevention and review components are whitelisted; every real status key is covered or withheld', async () => {
    const r = await get('/p/status');
    expect(r.body.data.prevention).toMatchObject({ enabled: true, wouldHave: 6, liabilitySettled: 6, killSwitch: false, checkouts: 3, issuers: 3 });
    expect(r.body.data.review).toMatchObject({ enabled: false, reason: 'disabled_by_env', caps: { maxPerRun: 10, maxPerHour: 10, dailyBudgetUsd: 0.25, reserveUsd: 0.02 } });
    expect(JSON.stringify(r.body)).not.toMatch(LEAK);
    const real = Object.keys(runtime.prevention.status());
    expect(new Set([...Object.keys(PREVENTION_STATUS_KEYS), ...PREVENTION_STATUS_WITHHELD])).toEqual(new Set(['enabled', 'reason', 'statusError', ...real]));
    expect(new Set(Object.keys(REVIEW_STATUS_KEYS))).toEqual(new Set(['enabled', 'reason', 'statusError', ...Object.keys(runtime.prevention.reviewer.status())]));
    expect(INGESTION_STATUS_KEYS).toMatchObject({ preventionTimeouts: 'count', preventionFailed: 'count' });
  });
});

describe('open /overview', () => {
  it('counts by policy x outcome, carrier, basis, holds and policy modes; amount at risk per distinct checkout; no ids', async () => {
    const r = await get('/p/overview?hours=24');
    const p = r.body.data.prevention;
    expect(p.byPolicy['TS-PAY-3DS']).toEqual({ would_have: 3, flagged: 0, review_queued: 0, executed: 0 });
    expect(p.byPolicy['TS-PAY-VELOCITY-HOLD'].would_have).toBe(3);
    expect(p.liability).toEqual({ issuer: 6, merchant: 0, none: 0, pending: 0 });
    expect(p.basis).toEqual({ deterministic: 6, agent_raise: 0 });
    expect(p.checkouts).toBe(3);
    expect(p.amountAtRiskUsd).toBe(149.97);
    expect(p.amountAtRiskByCarrierUsd).toEqual({ issuer: 149.97, merchant: 0, none: 0, pending: 0, mixed: 0 });   // M1: by carrier
    expect(p.holds).toMatchObject({ placed: 1, byKind: { card: 0, device: 1, bin: 0 }, byOutcome: { would_have: 1, executed: 0 } });
    expect(p.policyModes).toEqual({ 'TS-PAY-3DS': 'shadow', 'TS-PAY-DECLINE': 'shadow', 'TS-PAY-VELOCITY-HOLD': 'shadow', 'TS-PAY-REVIEW': 'shadow' });
    expect(r.body.data.scores.agent).toEqual({ reviewed: 1, raised: 1, skipped: 2 });
    expect(JSON.stringify(r.body)).not.toMatch(LEAK);
  });
  it('migration 027 missing -> prevention null + preventionMigrationRequired; any other error -> null, never 500, no message', async () => {
    const a = await get('/no027/overview?hours=6');
    expect(a.status).toBe(200);
    expect(a.body.data).toMatchObject({ prevention: null, preventionMigrationRequired: true });
    const b = await get('/broken/overview?hours=6');
    expect(b.status).toBe(200);
    expect(b.body.data.prevention).toBeNull();
    expect(b.body.data).not.toHaveProperty('preventionMigrationRequired');
    expect(JSON.stringify(b.body)).not.toMatch(/boom|CHK-/);
  });
});

describe('admin /checkouts', () => {
  it('needs the token; each row shows its actions masked (kinds and expiry, never targets or ids) and the agent result', async () => {
    expect((await get('/p/checkouts')).status).toBe(401);
    const r = await get('/p/checkouts?hours=24', TOKEN);
    const row = r.body.data.checkouts.find(c => c.checkoutId === 'CHK-TEST-000001');
    expect(row.actions.map(a => a.policyId).sort()).toEqual(['TS-PAY-3DS', 'TS-PAY-VELOCITY-HOLD']);
    const hold = row.actions.find(a => a.policyId === 'TS-PAY-VELOCITY-HOLD');
    expect(hold).toMatchObject({ outcome: 'would_have', mode: 'shadow', carrier: 'issuer', amountAtRisk: 49.99, holds: [{ kind: 'device', expiresAt: '2026-12-11T12:01:00.000Z' }] });
    expect(Object.keys(hold).sort()).toEqual(['action', 'amountAtRisk', 'band', 'basis', 'carrier', 'heldBy', 'holds', 'mode', 'outcome', 'policyId', 'preventionState', 'reasonCodes']);
    expect(row.agent).toEqual({ version: 'pay-grey-review-v1', status: 'done', verdict: 'BLOCK', escalated: false, band: 'high', raised: true });
    expect(JSON.stringify(r.body.data.checkouts.map(c => c.actions))).not.toMatch(/PAC-|PHD-|dvk_|cfp_|targetRef|990001/);
    const m = await get('/no027/checkouts?hours=24', TOKEN);
    expect(m.status).toBe(200);
    expect(m.body.data.checkouts.every(c => c.actions === null && !('actionsError' in c))).toBe(true);   // missing 027: unchanged
    expect(row).not.toHaveProperty('actionsError');
  });
  it('final fix M4: a pay_actions read error degrades each row to actions null + a code-only marker, never a 500', async () => {
    const r = await get('/broken/checkouts?hours=24', TOKEN);
    expect(r.status).toBe(200);
    expect(r.body.data.checkouts.length).toBe(3);   // the P1 columns stay readable
    for (const c of r.body.data.checkouts) expect(c).toMatchObject({ actions: null, actionsError: 'actions_read_failed' });
    expect(r.body.data.checkouts.find(c => c.checkoutId === 'CHK-TEST-000001').agent).toMatchObject({ verdict: 'BLOCK' });
    expect(JSON.stringify(r.body)).not.toMatch(/boom|ECONNRESET/);
  });
});

describe('status pins and boot isolation', () => {
  it('the breaker counters and queue depth are whitelisted code-only counts and reach the open route', async () => {
    const r = await get('/p/status');
    for (const k of ['skippedBreaker', 'skippedQueueFull', 'issuersSkipped', 'breakerTrips', 'consecutiveFailures', 'queueDepth', 'holdFailed']) {
      expect(PREVENTION_STATUS_KEYS[k]).toBe('count');
      expect(r.body.data.prevention).toHaveProperty(k);
    }
    expect(PREVENTION_STATUS_KEYS.breakerState).toBe('code');
    // final fix I1 / M3 / M6: step latency (p50/p95, ms, rolling window) and the hand-off / sweep counters reach the open route
    expect(PREVENTION_STATUS_KEYS.stepLatencyMs).toBe('latency');
    expect(Object.keys(r.body.data.prevention.stepLatencyMs).sort()).toEqual(['p50', 'p95', 'samples']);
    expect(r.body.data.prevention.stepLatencyMs.samples).toBeGreaterThan(0);
    expect(Number.isFinite(r.body.data.prevention.stepLatencyMs.p95)).toBe(true);
    for (const k of ['inFlight', 'passFailed', 'agentRowMissing', 'sweeps', 'settleSwept', 'sweepSkipped', 'sweepFailed']) {
      expect(PREVENTION_STATUS_KEYS[k]).toBe('count');
      expect(r.body.data.prevention).toHaveProperty(k);
    }
    expect(r.body.data.prevention.breakerState).toBe('closed');
    expect(r.body.data.prevention).not.toHaveProperty('review');
  });
  it('A19: api.js and status-view.js and overview.js never statically import executor / prevention / actions-config', () => {
    for (const f of ['api.js', 'status-view.js', 'overview.js']) {
      const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      expect(src.length).toBeGreaterThan(500);
      expect(src).not.toMatch(/^\s*import[^;]*['"]\.\/(executor|prevention|actions-config)\.js['"]/m);
    }
  });
  it('strict query validation on the new reads keeps the fixed 400 message', async () => {
    const r = await get('/p/overview?hours=abc');
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid hours: expected an integer 1..720');
  });
});
