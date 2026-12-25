// plan K3 Task 8a: the farm, farm detail and operator reputation reads. Admin only, 503 migrationRequired without 032,
// principals masked and cut, no full hash, key id or mandate scope; open routes carry counts and component states only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createKyaRouter } from '../api.js';
import { farmWorld, testingRows, principal, OPERATOR, NOW } from '../farms/__tests__/farm-world.js';
import { FARM_ID_PREFIX } from '../../../agents/core/agent-identity/farm-detect.js';
import { FARM_ID_RE, CAMPAIGN_STATUSES } from '../k3-tables.js';
import { MEMBERS_SHOWN, EVENTS_SHOWN } from '../farms-api.js';

const TOKEN = 'kya-test-admin-token';
const HASH = /k(?:pr|in|dv|ds|ir|pm|cp|ln|rg|dm|nc|ip|kh)_[a-p]{9,}/;
const IDS = /KOP-[A-P]{16}|KFM-[A-P]{16}|KAG-[A-P]{16}|KSIM-/;
let w; const servers = []; let call; let farmId;

async function serve(runtime) {
  const app = express();
  app.use('/api/kya', createKyaRouter({ getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => w.clock(), log: () => {} }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api/kya`;
  return async (path, token = TOKEN) => { const r = await fetch(base + path, { headers: token ? { 'x-safety-admin-token': token } : {} }); return { status: r.status, body: await r.json() }; };
}
const ROUTES = () => ['/farms', `/farms/${farmId}`, `/operators/${OPERATOR}/reputation`, '/benchmark'];
const runtimeOf = (over = {}) => ({ coreStatus: { enabled: true, reason: null }, services: { stores: w.stores, registry: w.registry }, intelligence: w.k3, intelligenceStatus: { enabled: true, reason: null }, ...over });

beforeAll(async () => {
  w = await farmWorld();
  await w.store(testingRows('a', { people: 4 }));
  await w.farms.decide();
  farmId = w.campaigns()[0].campaignId;
  call = await serve(runtimeOf());
});
afterAll(async () => { await Promise.all(servers.map(s => new Promise(r => s.close(r)))); });

describe('access', () => {
  it('every new route: 401 without the admin token', async () => {
    for (const p of ROUTES()) expect((await call(p, null)).status, p).toBe(401);
  });
  it('every new route: 401 with a wrong token', async () => {
    for (const p of ROUTES()) for (const wrong of ['wrong', `${TOKEN}x`, TOKEN.slice(1)]) expect((await call(p, wrong)).status, p).toBe(401);
  });
  it('every new route: 503 migrationRequired without 032', async () => {
    const off = await serve(runtimeOf({ intelligence: null, intelligenceStatus: { enabled: false, reason: 'migration_032_missing' } }));
    for (const p of ROUTES()) {
      const r = await off(p);
      expect([p, r.status, r.body.error, r.body.migrationRequired]).toEqual([p, 503, 'migration_032_missing', true]);
    }
  });
  it('a table that is missing at read time is the same answer', async () => {
    const gone = () => { throw Object.assign(new Error('relation "kya_campaigns" does not exist'), { code: '42P01' }); };
    const broken = await serve(runtimeOf({ intelligence: { ...w.k3, stores: { ...w.k3.stores, campaigns: { listWhere: gone, get: gone } } } }));
    for (const p of ['/farms', `/farms/${farmId}`]) expect((await broken(p)).body).toMatchObject({ error: 'migration_032_missing', migrationRequired: true });
  });
  it('K3 off for another reason: 503 with it, and the reports stay readable', async () => {
    const off = await serve(runtimeOf({ intelligence: null, intelligenceStatus: { enabled: false, reason: 'disabled_by_env' } }));
    const r = await off('/farms');
    expect([r.status, r.body.error, r.body.migrationRequired]).toEqual([503, 'intelligence_off:disabled_by_env', undefined]);
    expect((await off('/benchmark')).status).toBe(200);
  });
  it('strict queries and ids', async () => {
    for (const p of ['/farms?status=open', '/farms?limit=0', '/farms?limit=201', '/farms/KFM-bad', '/operators/KOP-bad/reputation']) expect((await call(p)).status, p).toBe(400);
    expect((await call(`/farms/${FARM_ID_PREFIX}${'A'.repeat(16)}`)).body.error).toBe('farm_not_found');
    expect((await call(`/operators/KOP-${'P'.repeat(16)}/reputation`)).body.error).toBe('operator_not_found');
  });
  it('the restated farm id shape and statuses are those of the job', () => {
    expect(FARM_ID_RE.test(`${FARM_ID_PREFIX}${'A'.repeat(16)}`)).toBe(true);
    expect(CAMPAIGN_STATUSES).toEqual(['ACTIVE', 'CLOSED']);
  });
});

describe('farms', () => {
  it('the list: counts, shared infrastructure and evidence values, no member', async () => {
    const r = await call('/farms');
    expect(r.body.data).toMatchObject({ status: null, total: 1 });
    expect(r.body.data.farms[0]).toMatchObject({
      campaignId: farmId, status: 'ACTIVE', operatorId: OPERATOR, families: ['testing'], memberCount: 4, checkoutCount: 12, closedReason: null, originId: null, foundLate: false,
      shared: { instrument: 0, device: 1, destination: 0 }
    });
    expect(r.body.data.farms[0].evidence.testing).toMatchObject({ principals_per_device: 4 });
    expect((await call('/farms?status=CLOSED')).body.data.total).toBe(0);
    expect(JSON.stringify(r.body)).not.toMatch(HASH);
    expect(JSON.stringify(r.body)).not.toContain('kpr_');
  });
  it('the detail: each condition beside its threshold, members masked, node counts by kind', async () => {
    const r = await call(`/farms/${farmId}`);
    const f = r.body.data;
    const row = w.campaigns()[0];
    expect(f.rule).toEqual({ version: row.version, comparable: true, minPrincipals: 3 });
    expect(f.conditions).toEqual([{ family: 'testing', known: true, conditions: [
      { id: 'instruments_per_device', value: expect.any(Number), threshold: 5 }, { id: 'declined_share', value: expect.any(Number), threshold: 0.3 }, { id: 'principals_per_device', value: 4, threshold: 3 }] }]);
    expect(f.nodes).toEqual({ operator: 1, agents: 1, principals: 4, instrument: 0, device: 1, destination: 0 });
    expect(f.members).toHaveLength(4);
    expect(f.members.every(m => /^…[a-p]{4}$/.test(m))).toBe(true);
    expect(f.members).toContain(`…${principal('a-p0').slice(-4)}`);
    const text = JSON.stringify(r.body);
    expect(text).not.toMatch(HASH);
    expect(text).not.toContain(row.keyId);
    expect(text).not.toMatch(/pastMembers|keyId|scope|infrastructure|runIds/);
  });
  it('many members are cut and past members left out; thresholds of another rule version are not shown; an unknown group is said to be unknown', async () => {
    const row = w.campaigns()[0];
    const many = Array.from({ length: 30 }, (_, i) => principal(`many-${i}`));
    const other = { ...row, campaignId: `KFM-${'B'.repeat(16)}`, members: many, pastMembers: [principal('gone')], version: 'kya-farm-v1-kya-behaviour-v1', status: 'CLOSED', closedReason: 'stale', charged: false, originId: farmId,
      evidence: { ...row.evidence, memberCount: 30 } };
    await w.k3.stores.campaigns.put(other);
    const f = (await call(`/farms/${other.campaignId}`)).body.data;
    expect([f.members.length, f.memberCount]).toEqual([MEMBERS_SHOWN, 30]);
    expect(f.rule.comparable).toBe(false);
    expect(f.conditions[0].conditions.every(c => c.threshold === null)).toBe(true);
    expect([f.originId, f.foundLate]).toEqual([farmId, true]);
    const list = (await call('/farms?limit=1')).body.data;
    expect([list.total, list.farms.length]).toEqual([2, 1]);
    await w.k3.stores.campaigns.delete?.(other.campaignId);
    w.db.tables.get('kya_campaigns').delete(other.campaignId);
  });
});

describe('operator reputation', () => {
  it('no summary yet is Unrated, its own state; events carry code, points now and time only', async () => {
    const r = await call(`/operators/${OPERATOR}/reputation`);
    expect(r.body.data).toMatchObject({ operatorId: OPERATOR, status: 'active', state: 'unrated', computed: false, score: null, reasons: [], recommendation: { latest: null, heldBack: false, below: false } });
    expect(r.body.data.events).toEqual([{ code: 'rep_farm_active', points: expect.any(Number), ts: expect.any(String) }]);
    expect(r.body.data.events[0].points).toBeGreaterThan(39);
  });
  it('the last 50 events, newest first, points aged by the half life; reasons beside a recommendation and one held back', async () => {
    for (let i = 0; i < 60; i++) await w.reputation.record({ operatorId: OPERATOR, code: 'rep_hijack_incident', sourceType: 'verification', sourceId: `KVR-${'A'.repeat(14)}${'ABCDEFGHIJKLMNOP'[i >> 4]}${'ABCDEFGHIJKLMNOP'[i % 16]}`, ts: new Date(NOW - 30 * 86400000 - i * 1000).toISOString(), runId: null, simulated: false });
    const summary = { state: 'rated', score: 12, reasons: [{ code: 'rep_farm_active', points: 40, count: 1 }], version: 'kya-reputation-v1', computedAt: new Date(w.clock()).toISOString() };
    await w.registry.recordReputation(OPERATOR, summary);
    await w.stores.actions.put({ actionId: `KAC-${'A'.repeat(16)}`, verificationId: `KVR-${'A'.repeat(16)}`, subjectKind: 'operator', subjectId: OPERATOR, policyId: 'TS-KYA-RESTRICT', mode: 'shadow', action: 'recommend_restriction', outcome: 'would_have', reasonCodes: ['operator_failures'], ts: new Date(w.clock() - 3600e3).toISOString(), runId: null, simulated: false });
    let d = (await call(`/operators/${OPERATOR}/reputation`)).body.data;
    expect(d.events).toHaveLength(EVENTS_SHOWN);
    expect(d.events[0].code).toBe('rep_farm_active');
    expect(d.events[1].points).toBeCloseTo(1.5, 1);
    expect([d.state, d.score, d.reasons, d.recommendBelow]).toEqual(['rated', 12, summary.reasons, 40]);
    expect(d.recommendation).toEqual({ below: true, heldBack: true, latest: { ts: expect.any(String), mode: 'shadow', outcome: 'would_have', reasonCodes: ['operator_failures'], from: 'failed_checks' } });
    await w.stores.actions.put({ actionId: `KAC-${'B'.repeat(16)}`, verificationId: null, subjectKind: 'operator', subjectId: OPERATOR, policyId: 'TS-KYA-RESTRICT', mode: 'shadow', action: 'recommend_restriction', outcome: 'would_have', reasonCodes: ['rep_farm_active'], ts: new Date(w.clock()).toISOString(), runId: null, simulated: false });
    d = (await call(`/operators/${OPERATOR}/reputation`)).body.data;
    expect([d.recommendation.heldBack, d.recommendation.latest.from]).toEqual([false, 'reputation']);
    expect(JSON.stringify(d)).not.toMatch(/sourceId|eventId|KVR-|KAC-/);
  });
});

describe('open routes', () => {
  it('/overview and /status add counts and states only', async () => {
    const o = (await call('/overview', null)).body.data;
    expect(o.farms).toEqual({ ACTIVE: 1, CLOSED: 0 });
    expect(o.operatorReputation).toEqual({ rated: 1, unrated: 0, notComputed: 0 });
    const s = (await call('/status', null)).body.data;
    expect(s.farms).toMatchObject({ active: 1 });
    expect(JSON.stringify([o, s])).not.toMatch(IDS);
    expect(JSON.stringify([o, s])).not.toMatch(HASH);
  });
  it('/overview counts farms in the database, not by reading them; a read that fails takes away the farm counts only', async () => {
    const reads = []; const campaigns = { countWhere: async (f, v) => { reads.push([f, v]); return v === 'ACTIVE' ? 3 : 70000; }, listWhere: () => { throw new Error('read in full'); } };
    const withFarms = (c) => serve(runtimeOf({ intelligence: { ...w.k3, stores: { ...w.k3.stores, campaigns: c } } }));
    expect((await (await withFarms(campaigns))('/overview', null)).body.data.farms).toEqual({ ACTIVE: 3, CLOSED: 70000 });
    expect(reads).toEqual([['status', 'ACTIVE'], ['status', 'CLOSED']]);
    const failing = await (await withFarms({ countWhere: async () => { throw Object.assign(new Error('SECRET'), { code: 'ECONNRESET' }); } }))('/overview', null);
    expect([failing.status, failing.body.data.farms, failing.body.data.operators.active]).toEqual([200, null, 1]);
  });
  it('/overview without K3: farms are not counted, never zero', async () => {
    const off = await serve(runtimeOf({ intelligence: null }));
    expect((await off('/overview', null)).body.data.farms).toBeNull();
  });
});
