// Plan P4 rulings 8-10 (R1, R2): TS-PAY-MODEL in shadow, the blend inside the executor's one snapshot, the stored model score,
// fail-open, boot reasons, the open status whitelist and the admin drift route.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PaymentsExecutor } from '../executor.js';
import { PAYMENTS_PACK, PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY_ID, PAYMENTS_MODEL_POLICY } from '../policies/payments-pack.js';
import { ACTIONS_CONFIG } from '../actions-config.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { ScoreStore } from '../stores.js';
import { startPaymentsServices } from '../boot.js';
import { setPaymentsRuntime } from '../runtime.js';
import { createPaymentsRiskRouter } from '../api.js';
import { checkoutEvent, TEST_KEY } from './helpers/events.js';

const ALL = [...PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY];
const registry = (mode = 'shadow', over = {}) => ({ get: (id) => { const p = ALL.find(x => x.policyId === id); return p ? { ...p, mode: over[id] ?? mode, version: 1 } : null; } });
const checkout = (over = {}) => ({ checkoutId: 'CHK-MODEL-000001', eventId: 'PCE-MODEL-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-M', simulated: true, buyerId: 'BYR-SECRETBUYER', amount: 250, issuer: null, cardFingerprint: 'cfp_' + 'c'.repeat(32), deviceKey: 'dvk_' + 'd'.repeat(32), bin: '990001', ...over });
const score = (band, value = 40) => ({ value, band, weightsVersion: 'pay-weights-v0', factors: [] });
const model = (band) => ({ version: 'pay-risk-v1', value: band === 'high' ? 99 : band === 'grey' ? 50 : 1, band, status: 'ok', reason: null, ms: 1.2 });
const exec = (reg, controls = { isKillSwitchOn: () => false }, db = fakeQueryDb()) => new PaymentsExecutor({ getDb: () => db, getRegistry: () => reg, getControls: () => controls, getAudit: () => null, config: ACTIONS_CONFIG, log: () => {} });
const shape = (recs) => recs.map(r => [r.actionId, r.policyId, r.band, r.outcome]).sort();

describe('TS-PAY-MODEL in the pack (R1)', () => {
  it('is a fifth pack row in shadow at packVersion 1; the action lists stay four', () => {
    expect(PAYMENTS_PACK.policies.map(p => p.policyId)).toEqual(['TS-PAY-3DS', 'TS-PAY-DECLINE', 'TS-PAY-VELOCITY-HOLD', 'TS-PAY-REVIEW', 'TS-PAY-MODEL']);
    expect(PAYMENTS_MODEL_POLICY).toMatchObject({ policyId: PAYMENTS_MODEL_POLICY_ID, mode: 'shadow', packVersion: 1, automaticAtBlock: false, action: 'model_blend' });
    expect(PAYMENTS_POLICIES).toHaveLength(4);
  });
});

describe('the blend in the executor (ruling 8)', () => {
  it('shadow: fired rules, bands and action ids equal a run without a model; the would-raise is a code on the record', async () => {
    const a = await exec(registry('shadow')).decide({ checkout: checkout(), score: score('grey'), band: 'grey', raw: null });
    const b = await exec(registry('shadow')).decide({ checkout: checkout(), score: score('grey'), band: 'grey', raw: null, model: model('high') });
    expect(shape(b)).toEqual(shape(a));
    expect(b[0].model).toMatchObject({ version: 'pay-risk-v1', band: 'high', mode: 'shadow', wouldRaise: true, raised: false });
    expect(b[0].reasonCodes).toContain('model_would_raise');
    expect(a[0].model).toBeUndefined();
  });
  it('block: raises grey -> high (review fires), never to critical (no decline), never lowers', async () => {
    const r = await exec(registry('shadow', { [PAYMENTS_MODEL_POLICY_ID]: 'block' })).decide({ checkout: checkout(), score: score('grey'), band: 'grey', model: model('high') });
    expect(r.map(x => x.policyId)).toEqual(['TS-PAY-REVIEW']);
    expect(r[0]).toMatchObject({ band: 'high', deterministicBand: 'grey' });
    expect(r[0].reasonCodes).toContain('model_raise');
    const keep = await exec(registry('shadow', { [PAYMENTS_MODEL_POLICY_ID]: 'block' })).decide({ checkout: checkout({ checkoutId: 'CHK-MODEL-000002' }), score: score('critical', 90), band: 'critical', model: model('low') });
    expect(keep.map(x => x.policyId)).toContain('TS-PAY-DECLINE');
  });
  it('kill switch, null / throwing controls, an unregistered model policy and a missing registry all keep shadow', async () => {
    const at = { [PAYMENTS_MODEL_POLICY_ID]: 'block' };
    for (const controls of [{ isKillSwitchOn: () => true }, null, { isKillSwitchOn: () => { throw new Error('x'); } }]) {
      const r = await exec(registry('shadow', at), controls).decide({ checkout: checkout(), score: score('grey'), band: 'grey', model: model('high') });
      expect(r.every(x => x.band === 'grey')).toBe(true);
      expect(r[0].model).toMatchObject({ mode: 'shadow', fallback: 'kill_switch', raised: false });
    }
    const four = { get: (id) => (id === PAYMENTS_MODEL_POLICY_ID ? null : registry('shadow').get(id)) };
    const r = await exec(four).decide({ checkout: checkout(), score: score('grey'), band: 'grey', model: model('high') });
    expect(r[0].model).toMatchObject({ mode: 'shadow', fallback: 'policy_not_registered' });
  });
  it('pass 2 (agent_raise) ignores the model', async () => {
    const r = await exec(registry('shadow', { [PAYMENTS_MODEL_POLICY_ID]: 'block' })).decide({ checkout: checkout(), score: score('grey'), band: 'high', basis: 'agent_raise', model: model('low') });
    expect(r[0].model).toBeUndefined();
  });
});

describe('ingestion stores the model score beside the unchanged deterministic score (ruling 9)', () => {
  const ingest = async (scorer) => {
    const db = fakeQueryDb();
    const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, riskEventsEnabled: false, log: () => {}, ...(scorer ? { model: scorer } : {}) });
    const admit = vi.fn(() => ({ admitted: true, done: Promise.resolve([]) }));
    ing.setPrevention({ admitCheckout: admit, admitIssuer: vi.fn() });
    const ev = checkoutEvent();
    expect((await ing.ingest('payments.checkout', JSON.stringify(ev))).status).toBe('ingested');
    return { row: await new ScoreStore({ getDb: () => db }).get(ev.checkoutId), admit };
  };
  it('ok, unavailable and absent', async () => {
    const ok = { score: vi.fn(async ({ signal }) => ({ version: 'pay-risk-v1', value: 12, band: 'low', status: 'ok', reason: null, ms: 0.5, _seen: Object.keys(signal).length })) };
    const a = await ingest(ok);
    expect(a.row.model).toMatchObject({ version: 'pay-risk-v1', value: 12, status: 'ok' });
    expect(a.row).toHaveProperty('value');
    expect(a.row).toHaveProperty('computedMs');
    expect(ok.score.mock.calls[0][0].checkoutId).toMatch(/^CHK-/);
    expect(a.admit.mock.calls[0][0].model).toMatchObject({ value: 12 });
    const down = { score: vi.fn(async () => ({ version: 'pay-risk-v1', value: null, band: null, status: 'unavailable', reason: 'timeout', ms: 30 })) };
    expect((await ingest(down)).row.model).toMatchObject({ status: 'unavailable', reason: 'timeout' });
    const none = await ingest(null);
    expect(none.row).not.toHaveProperty('model');
    expect(none.admit.mock.calls[0][0].model ?? null).toBeNull();
  });
  it('a throwing or garbage scorer stores an unavailable code; the deterministic fields equal a run without a model', async () => {
    const none = await ingest(null);
    const thrown = await ingest({ version: 'pay-risk-v1', score: vi.fn(async () => { throw new Error('BYR-SECRET leaked text'); }) });
    expect(thrown.row.model).toEqual({ version: 'pay-risk-v1', value: null, band: null, status: 'unavailable', reason: 'error', ms: null });
    const garbage = await ingest({ score: vi.fn(async () => ({ version: 'v 1 <x>', status: 'ok', value: 3, band: 'purple', reason: 'free text here' })) });
    expect(garbage.row.model).toMatchObject({ version: null, value: null, band: null, status: 'unavailable', reason: 'bad_output' });
    const { model: _m, ...det } = thrown.row;
    const strip = (r) => { const { computedMs: _c, ...rest } = r; return rest; };
    expect(strip(det)).toEqual(strip(none.row));
    expect(JSON.stringify([thrown.row, garbage.row])).not.toMatch(/BYR-|free text/);
  });
});

describe('boot (fail-open, codes only)', () => {
  beforeEach(() => setPaymentsRuntime(null));
  const okDb = () => ({ count: vi.fn(async () => 0) });
  const opts = (env, loadModel) => ({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_PREVENTION: 'false', PAYMENTS_DISPUTES: 'false', PAYMENTS_CAMPAIGNS: 'false', ...env }, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: () => ({ keyId: 'abcd1234' }) })), loadModel, log: vi.fn() });
  it.each([
    [{ PAYMENTS_MODEL: 'false', TRITON_URL: 'http://localhost:8010' }, null, 'disabled_by_env'],
    [{}, null, 'triton_url_missing'],
    [{ TRITON_URL: 'http://localhost:8010' }, async () => ({ loadModelMeta: () => { throw Object.assign(new Error('x'), { code: 'model_meta_missing' }); } }), 'model_meta_missing'],
    [{ TRITON_URL: 'http://localhost:8010' }, async () => ({ loadModelMeta: () => ({}), verifyModelFile: () => { throw Object.assign(new Error('x'), { code: 'model_sha_mismatch' }); } }), 'model_sha_mismatch']
  ])('model OFF with a code: %#', async (env, loadModel, reason) => {
    const o = opts(env, loadModel ?? (async () => { throw new Error('should not load'); }));
    const rt = await startPaymentsServices(o);
    expect(rt.modelStatus).toEqual({ enabled: false, reason });
    expect(rt.ingestionStatus.enabled).toBe(true);
    expect(o.createIngestion.mock.calls[0][0]).not.toHaveProperty('model');
    expect(o.log).toHaveBeenCalledWith(`[payments] model OFF: ${reason}`);
  });
  it('a failing model loader is config_invalid; an ingestion that never starts leaves the model off (ingestion_off)', async () => {
    const o = opts({ TRITON_URL: 'http://localhost:8010' }, async () => { throw Object.assign(new Error('x'), { code: 'ERR_MODULE_NOT_FOUND' }); });
    expect((await startPaymentsServices(o)).modelStatus).toEqual({ enabled: false, reason: 'config_invalid:ERR_MODULE_NOT_FOUND' });
    setPaymentsRuntime(null);
    const scorer = { status: () => ({}), backend: { ready: async () => true } };
    const o2 = opts({ TRITON_URL: 'http://localhost:8010' }, async () => ({ loadModelMeta: () => ({}), verifyModelFile: () => 'sha', createTritonModelScorer: () => scorer }));
    o2.createIngestion = vi.fn(() => ({ start: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); }), stop: vi.fn(async () => {}), status: () => ({}) }));
    const rt = await startPaymentsServices(o2);
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'start_failed:KAFKA_DOWN' });
    expect(rt.model).toBeNull();
    expect(rt.modelStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
  });
  it('model on: the scorer reaches the ingestion factory', async () => {
    const scorer = { status: () => ({}), backend: { ready: async () => true } };
    const o = opts({ TRITON_URL: 'http://localhost:8010' }, async () => ({ loadModelMeta: () => ({ modelName: 'pay-risk-v1' }), verifyModelFile: () => 'sha', createTritonModelScorer: () => scorer }));
    const rt = await startPaymentsServices(o);
    expect(rt.modelStatus).toEqual({ enabled: true, reason: null });
    expect(o.createIngestion.mock.calls[0][0].model).toBe(scorer);
  });
});

describe('routes', () => {
  // no supertest in the repo: listen on an ephemeral port and use fetch (api.test.js:36-41 pattern)
  const serve = async (rt) => {
    const a = express();
    a.use('/api/payments/risk', createPaymentsRiskRouter({ getDb: () => fakeQueryDb(), getRuntime: () => rt, adminRead: (req, res, next) => (req.get('X-Safety-Admin-Token') === 'ok' ? next() : res.status(401).json({ success: false })) }));
    const srv = await new Promise(r => { const s2 = a.listen(0, () => r(s2)); });
    const base = `http://127.0.0.1:${srv.address().port}/api/payments/risk`;
    const get = (path, token) => fetch(`${base}${path}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));
    return { get, close: () => new Promise(r => srv.close(r)) };
  };
  it('/status.model is whitelisted; /model/drift is admin-only and 503 when the model is off', async () => {
    const rt = { modelStatus: { enabled: true, reason: null }, model: { status: () => ({ version: 'pay-risk-v1', backend: 'triton', scored: 3, unavailable: 1, lastFailureCode: 'timeout', latencyMs: { p50: 1, p95: 2, samples: 4 }, windowSamples: 3, breaker: 'CLOSED', secret: 'BYR-X' }), drift: () => ({ modelVersion: 'pay-risk-v1', samples: 3, status: 'insufficient', features: [], score: null }) } };
    const on = await serve(rt);
    try {
      const s = await on.get('/status');
      expect(s.body.data.model).toMatchObject({ enabled: true, version: 'pay-risk-v1', scored: 3, breaker: 'CLOSED' });
      expect(JSON.stringify(s.body)).not.toMatch(/BYR-/);
      expect((await on.get('/model/drift')).status).toBe(401);
      expect((await on.get('/model/drift', 'ok')).body.data.status).toBe('insufficient');
    } finally { await on.close(); }
    const offSrv = await serve({ modelStatus: { enabled: false, reason: 'triton_url_missing' }, model: null });
    try {
      const off = await offSrv.get('/model/drift', 'ok');
      expect(off.status).toBe(503);
      expect(off.body).toEqual({ success: false, error: 'model_off', reason: 'triton_url_missing' });
    } finally { await offSrv.close(); }
  });
});
