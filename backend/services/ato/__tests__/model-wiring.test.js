// Plan ATO-4 rulings 1, 10, 11, 12: TS-ATO-MODEL starts in shadow; the model score is recorded beside the deterministic score
// and changes no decision while shadow (identical rules, bands and action ids); above shadow it raises only; kill switch ->
// shadow; Triton failures fail open; the ingestion stores the model as a sibling of score; boot and the routes are isolated.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PolicyRegistry } from '../../../agents/core/safety/policy-registry.js';
import { IdentityStore } from '../identity-store.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { ATO_PACK, ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { createAtoPrevention } from '../prevention.js';
import { createAtoIngestion } from '../ingestion.js';
import { applyModel } from '../model/blend.js';
import { loadModelMeta } from '../model/model-meta.js';
import { ModelScorer } from '../model/model-scorer.js';
import { startAtoServices } from '../boot.js';
import { setAtoRuntime } from '../runtime.js';
import { createAtoSecurityRouter } from '../api.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';

const meta = loadModelMeta();
const bands = { greyFrom: 31, highFrom: 80 };
const at = '2026-12-12T10:00:00.000Z';
const controlsOff = { isKillSwitchOn: () => false };
const controlsOn = { isKillSwitchOn: () => true };

async function registry(modelMode) {
  const saved = new Map();
  const reg = new PolicyRegistry({ store: { loadAll: async () => [...saved.values()], load: async (id) => saved.get(id) ?? null, save: async (p) => { saved.set(p.policyId, structuredClone(p)); } }, audit: null });
  await reg.init();
  for (const def of ATO_PACK.policies) await reg.register({ ...def, mode: def.policyId === ATO_POLICY_IDS.MODEL ? modelMode : 'shadow' });
  return reg;
}
const event = (model, over = {}) => ({ eventId: 'AEV-M1', type: 'PAYOUT_REQUESTED', sellerId: 'SLR-M1', sessionId: 'SES-M1', ts: at, amount: 500, runId: 'R1', simulated: true,
  score: { value: 35, band: 'grey', bands, factors: [], critical: [], weightsVersion: 'w' }, ...(model === undefined ? {} : { model }), ...over });
const highModel = { version: 'ato-risk-v1', value: 97, band: 'high', status: 'ok', reason: null, ms: 1 };

async function decide(ev, { modelMode = 'shadow', controls = controlsOff, onDecision = null } = {}) {
  const db = fakeQueryDb();
  const reg = await registry(modelMode);
  const p = createAtoPrevention({ getDb: () => db, getRegistry: () => reg, getControls: () => controls, onDecision, log: () => {} });
  await p.handle(ev, { raw: null, watchUntil: null });
  await p.stop({ timeoutMs: 1000 });
  return [...(db.tables.get('ato_actions')?.values() || [])].map(r => r.data).sort((a, b) => a.actionId.localeCompare(b.actionId));
}

describe('TS-ATO-MODEL in the pack', () => {
  it('is the fifth ATO policy, shadow, not automatic, scoring layer', () => {
    expect(ATO_POLICY_IDS.MODEL).toBe('TS-ATO-MODEL');
    const p = ATO_PACK.policies.at(-1);
    expect(p).toMatchObject({ policyId: 'TS-ATO-MODEL', mode: 'shadow', action: 'MODEL_BLEND', automaticAtBlock: false, packVersion: 1 });
  });
});

describe('action rules never route the model policy to the executor (preflight B-m3)', () => {
  it('a rule naming TS-ATO-MODEL is rejected', async () => {
    const { validateActionRules } = await import('../decide.js');
    const rule = { policyId: 'TS-ATO-MODEL', action: 'MODEL_BLEND', minBand: 'high', types: ['LOGIN_SUCCESS'], requiresSession: false };
    expect(() => validateActionRules({ version: 'x', rules: [rule] })).toThrow(/scoring-layer/);
  });
});

describe('applyModel', () => {
  it('shadow / draft / retired never change the band; flag, escalate and block raise only', () => {
    for (const mode of ['shadow', 'draft', 'retired']) expect(applyModel({ band: 'grey', reasons: [] }, highModel, { mode })).toMatchObject({ band: 'grey', reasons: ['model_would_raise'], model: { wouldRaise: true, mode } });
    for (const mode of ['flag', 'escalate', 'block']) expect(applyModel({ band: 'grey', reasons: [] }, highModel, { mode })).toMatchObject({ band: 'high', reasons: ['model_raise'] });
    expect(applyModel({ band: 'high', reasons: [] }, { ...highModel, band: 'low', value: 2 }, { mode: 'block' })).toMatchObject({ band: 'high', reasons: [], model: { wouldRaise: false } });
    expect(applyModel({ band: 'grey', reasons: [] }, { ...highModel, status: 'unavailable', band: null, value: null }, { mode: 'block' })).toMatchObject({ band: 'grey', reasons: [] });
    expect(applyModel({ band: 'low', reasons: [] }, null, { mode: 'block' })).toEqual({ band: 'low', reasons: [], model: null });
  });
});

describe('final fix minor 8: watch + campaign boost + model together', () => {
  // a low event of a watched account touching an ACTIVE campaign's payout account, with a model score far above highFrom
  const low = (model) => event(model, { eventId: 'AEV-M8', score: { value: 20, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' } });
  async function decideAll(ev, modelMode) {
    const db = fakeQueryDb();
    const reg = await registry(modelMode);
    const decided = [];
    const p = createAtoPrevention({ getDb: () => db, getRegistry: () => reg, getControls: () => controlsOff, onDecision: (_e, d) => decided.push(d), log: () => {} });
    await p.handle(ev, { raw: null, watchUntil: '2026-12-26T00:00:00.000Z', campaign: { hits: ['bank'], status: 'ok' } });
    await p.stop({ timeoutMs: 1000 });
    const recs = [...(db.tables.get('ato_actions')?.values() || [])].map(r => r.data).sort((a, b) => a.actionId.localeCompare(b.actionId));
    return { band: decided[0]?.band, recs };
  }
  it('model in shadow: watch and boost cap at grey, the model only adds model_would_raise; the same actions as without a model', async () => {
    const none = await decideAll(low(undefined), 'shadow');
    const shadow = await decideAll(low(highModel), 'shadow');
    expect(none.band).toBe('grey');                                   // watch + boost reach grey, never high
    expect(shadow.band).toBe('grey');
    expect(shadow.recs.map(a => [a.actionId, a.policyId, a.effectiveBand])).toEqual(none.recs.map(a => [a.actionId, a.policyId, a.effectiveBand]));
    expect(shadow.recs.length).toBeGreaterThan(0);
    for (const a of shadow.recs) {
      expect(a.reasonCodes).toEqual(expect.arrayContaining(['watch_boost', 'campaign_infra_bank', 'model_would_raise']));   // the watch already reached grey: the hit is recorded, no second boost
      expect(a.reasonCodes).not.toContain('model_raise');
      expect(a.watchVersion).toBeTruthy();
      expect(a.model).toMatchObject({ mode: 'shadow', wouldRaise: true });
    }
  });
  it('model at block: high is reached only through the model band (without a model the same event stays grey)', async () => {
    const none = await decideAll(low(undefined), 'block');
    const blocked = await decideAll(low(highModel), 'block');
    expect(none.band).toBe('grey');
    expect(blocked.band).toBe('high');
    expect(blocked.recs.every(a => a.effectiveBand === 'high' && a.reasonCodes.includes('model_raise'))).toBe(true);
    const lowModel = await decideAll(low({ ...highModel, value: 3, band: 'low' }), 'block');
    expect(lowModel.band).toBe('grey');                               // raise-only: a low model never lowers the boosted band
  });
});

describe('prevention with a model score', () => {
  it('shadow: the same rules fire with the same ids and bands as without a model; records carry the model', async () => {
    const without = await decide(event(undefined));
    const withModel = await decide(event(highModel));
    expect(withModel.map(a => [a.actionId, a.policyId, a.effectiveBand])).toEqual(without.map(a => [a.actionId, a.policyId, a.effectiveBand]));
    expect(without.length).toBeGreaterThan(0);
    for (const a of withModel) {
      expect(a.model).toMatchObject({ version: 'ato-risk-v1', value: 97, band: 'high', status: 'ok', mode: 'shadow', wouldRaise: true });
      expect(a.reasonCodes).toContain('model_would_raise');
      expect(a.outcome).toBe('would_have');
    }
    for (const a of without) expect(a.model).toBeNull();
  });
  it('block (a user promotion): the payout event is raised to high; the kill switch forces shadow again', async () => {
    const raised = await decide(event(highModel), { modelMode: 'block' });
    expect(raised.every(a => a.effectiveBand === 'high')).toBe(true);
    expect(raised.map(a => a.policyId)).toContain(ATO_POLICY_IDS.REVOKE_SESSION);   // REVOKE needs high (ato-actions-v1)
    expect(raised[0].reasonCodes).toContain('model_raise');
    const killed = await decide(event(highModel), { modelMode: 'block', controls: controlsOn });
    expect(killed.every(a => a.effectiveBand === 'grey')).toBe(true);
    expect(killed[0].model.mode).toBe('shadow');
  });
});

describe('unreadable controls fail safe to shadow (no blend)', () => {
  it('null and throwing getControls: grey stays grey and the model mode is shadow, even with TS-ATO-MODEL at block', async () => {
    for (const controls of [null, { isKillSwitchOn: () => { throw new Error('boom'); } }]) {
      const seen = [];
      const acts = await decide(event(highModel), { modelMode: 'block', controls, onDecision: (_e, d) => seen.push(d.band) });
      expect(acts.length).toBeGreaterThan(0);
      expect(acts.every(a => a.effectiveBand === 'grey')).toBe(true);
      expect(acts.every(a => a.model.mode === 'shadow' && a.model.wouldRaise === true)).toBe(true);
      expect(seen).toEqual(['grey']);
    }
  });
});

describe('onDecision receives the final band', () => {
  it('the model-raised band in every blending mode; the unchanged band in shadow', async () => {
    for (const modelMode of ['flag', 'escalate', 'block']) {
      const seen = [];
      await decide(event(highModel), { modelMode, onDecision: (_e, d) => seen.push(d.band) });
      expect(seen).toEqual(['high']);
    }
    const shadow = [];
    await decide(event(highModel), { modelMode: 'shadow', onDecision: (_e, d) => shadow.push(d.band) });
    expect(shadow).toEqual(['grey']);
  });
});

describe('ingestion model step', () => {
  let db;
  const identity = { sellerId: 'SLR-T1', country: 'NL', email: 'slr-t1@example.test', phone: '+1-555-0101', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_initial_0001', last4: '1111' }, passwordChangedAt: '2026-10-01T00:00:00.000Z', state: 'ACTIVE', lockReason: null, watchUntil: null, runId: 'R1', simulated: true, createdAt: '2026-11-26T00:00:00.000Z' };
  const raw = (n) => ({ schemaVersion: 1, eventId: `AEV-T-${n}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-T1', sessionId: 'SES-T-1', deviceFingerprint: 'fp:x', ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, outcome: 'success', ts: '2026-12-10T10:00:00.000Z', simulated: true, runId: 'R1' });
  beforeEach(async () => {
    db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
    await new IdentityStore({ getDb: () => db }).provision({ ...identity });
    await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated', runIds: ['R1'], runId: 'R1', simulated: true });
  });
  const ingest = async (backend, timeoutMs = 25, n = 1) => {
    const ing = createAtoIngestion({ getDb: () => db, log: () => {}, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80 }) });
    ing.setModel(new ModelScorer({ meta, backend, timeoutMs }));
    const r = await ing.ingest(raw(n));
    return { r, ev: db.tables.get('auth_events').get(`AEV-T-${n}`).data, ing };
  };
  it('stores the model beside the deterministic score; the score keeps its keys', async () => {
    const { r, ev, ing } = await ingest({ kind: 'lookup', predict: async () => ({ ok: true, probs: [0.42] }) });
    expect(r.status).toBe('ingested');
    expect(ev.model).toMatchObject({ version: 'ato-risk-v1', value: 42, status: 'ok', reason: null });
    expect(Object.keys(ev.score).sort()).toEqual(['band', 'bands', 'computedMs', 'critical', 'factors', 'featuresVersion', 'value', 'weightsVersion']);
    expect(ing.status()).toMatchObject({ modelScored: 1, modelUnavailable: 0 });
  });
  it('fails open: a hung or failing backend never fails or stalls the ingest', async () => {
    const t0 = Date.now();
    const { r, ev } = await ingest({ kind: 'triton', predict: () => new Promise(() => {}) }, 20);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.status).toBe('ingested');
    expect(ev.model).toMatchObject({ status: 'unavailable', reason: 'timeout', value: null });
    const failing = await ingest({ kind: 'triton', predict: async () => ({ ok: false, reason: 'breaker_open' }) }, 25, 3);
    expect(failing.ev.model).toMatchObject({ status: 'unavailable', reason: 'breaker_open' });
  });
  it('without a model nothing changes (no model field)', async () => {
    const ing = createAtoIngestion({ getDb: () => db, log: () => {} });
    await ing.ingest(raw(2));
    expect(db.tables.get('auth_events').get('AEV-T-2').data.model).toBeUndefined();
  });
});

describe('boot attachModel (failure-isolated, code-only reasons)', () => {
  beforeEach(() => setAtoRuntime(null));
  const okDb = () => ({ count: vi.fn(async () => 0) });
  const fakeIngestion = () => ({ start: vi.fn(async () => {}), stop: vi.fn(), status: () => ({}), setModel: vi.fn() });
  const base = (over = {}) => ({ env: { ATO_NOTIFICATIONS: 'false', ATO_RECOVERY: 'false', ATO_PREVENTION: 'false' }, getDb: okDb, getStreaming: vi.fn(async () => ({})), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => fakeIngestion()), log: vi.fn(), ...over });
  it('on with an injected backend: the scorer is handed to ingestion', async () => {
    const backend = { kind: 'triton', predict: async () => ({ ok: true, probs: [0.1] }), ready: async () => true, status: () => ({ state: 'CLOSED' }) };
    const rt = await startAtoServices(base({ createModelBackend: () => backend }));
    expect(rt.modelStatus).toEqual({ enabled: true, reason: null });
    expect(rt.ingestion.setModel).toHaveBeenCalledWith(rt.model);
  });
  it('off: disabled by env, no TRITON_URL, invalid meta, no ingestion; ingestion stays on', async () => {
    expect((await startAtoServices(base({ env: { ...base().env, ATO_MODEL: 'false' } }))).modelStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    setAtoRuntime(null);
    expect((await startAtoServices(base())).modelStatus).toEqual({ enabled: false, reason: 'triton_url_missing' });
    setAtoRuntime(null);
    const rt = await startAtoServices(base({ env: { ...base().env, TRITON_URL: 'http://localhost:8010' }, loadMeta: async () => ({ loadModelMeta: () => { throw Object.assign(new Error('x'), { code: 'model_meta_invalid:feature_ids' }); } }) }));
    expect(rt.modelStatus).toEqual({ enabled: false, reason: 'meta_invalid:model_meta_invalid:feature_ids' });
    expect(rt.ingestionStatus.enabled).toBe(true);
    setAtoRuntime(null);
    expect((await startAtoServices(base({ env: { ...base().env, ATO_INGESTION: 'false' } }))).modelStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
  });
});

describe('routes', () => {
  const TOKEN = 'test-admin-token-0123456789';
  const scorer = new ModelScorer({ meta, backend: { kind: 'lookup', predict: async () => ({ ok: true, probs: [0.5] }) } });
  const app = () => {
    const a = express();
    a.use(createAtoSecurityRouter({ getDb: () => fakeQueryDb(), getRuntime: () => ({ ingestionStatus: { enabled: true, reason: null }, modelStatus: { enabled: true, reason: null }, model: scorer }), adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
    return a;
  };
  const get = async (path, headers = {}) => {
    const server = app().listen(0);
    try { const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers }); return { status: res.status, body: await res.json() }; } finally { server.close(); }
  };
  it('/status.model is whitelisted (an extra field is dropped)', async () => {
    scorer.status = ((orig) => () => ({ ...orig.call(scorer), secretPath: '/models/x' }))(ModelScorer.prototype.status);
    const r = await get('/status');
    expect(r.body.data.model).toMatchObject({ enabled: true, version: 'ato-risk-v1', backend: 'lookup' });
    expect(r.body.data.model.secretPath).toBeUndefined();
  });
  it('/model/drift needs the admin read token', async () => {
    expect((await get('/model/drift')).status).toBe(401);
    const ok = await get('/model/drift', { 'x-safety-admin-token': TOKEN });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ modelVersion: 'ato-risk-v1', status: 'insufficient' });
  });
});
