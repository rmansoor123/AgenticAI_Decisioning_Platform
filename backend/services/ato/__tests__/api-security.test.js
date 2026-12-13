import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createAtoIngestion } from '../ingestion.js';
import { IdentityStore } from '../identity-store.js';
import { createAtoSecurityRouter, createSingleFlightCache, OVERVIEW_TTL_MS } from '../api.js';

const RUN = 'SIM-5-API';
const TOKEN = 'test-admin-token';
const now = Date.now();
const iso = (minAgo) => new Date(now - minAgo * 60e3).toISOString().replace(/\.\d{3}Z$/, '.000Z');
const raw = (n, over) => ({ schemaVersion: 1, eventId: `AEV-API-${n}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-A1', sessionId: 'SES-API-1', deviceFingerprint: 'fp-api', ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, userAgent: 'Mozilla/5.0 api', outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: iso(30), simulated: true, runId: RUN, ...over });
let server, base, db, broken, ingRef;
const statusRuntimes = {
  stopped: { ingestionStatus: { enabled: false, reason: 'stopped' }, ingestion: null, schedulerStatus: { enabled: false, reason: 'stopped' }, scheduler: null },
  failed: { ingestionStatus: { enabled: false, reason: 'start_failed:ECONNREFUSED' }, ingestion: null, schedulerStatus: { enabled: false, reason: 'scheduler_unavailable' }, scheduler: null },
  halted: { ingestionStatus: { enabled: true, reason: null }, ingestion: null, schedulerStatus: { enabled: true, reason: null, intervalMs: 1800000, worldSeed: 20261212 }, scheduler: { status: () => ({ enabled: false, intervalMs: 1800000, ticks: 2, lastTickAt: null, lastProduced: 10, lastError: '42P01' }) } },
  extra: { ingestionStatus: { enabled: true, reason: null }, ingestion: { status: () => ({ topic: 'auth.events', ingested: 5, lastEmail: 'a@example.test', lastSellerId: 'SLR-LEAK', rejectedBy: { ts: 2, 'bad key <x>': 1, leak: 'a@example.test' }, latencyMs: { p50: 1, p95: 2, samples: 3, ip: '198.19.0.9' } }) }, schedulerStatus: { enabled: true, reason: null }, scheduler: { status: () => ({ enabled: true, ticks: 1, lastRunId: 'SIM-LEAK', lastEmail: 'a@example.test' }) } },
  throwing: { ingestionStatus: { enabled: true, reason: null }, ingestion: { status: () => { throw Object.assign(new Error('x slr-a1@example.test'), { code: 'E_STATUS' }); } }, schedulerStatus: { enabled: false, reason: 'disabled_by_env' }, scheduler: null }
};

beforeAll(async () => {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-A1', country: 'NL', email: 'slr-a1@example.test', phone: '+1-555-0142', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_initial_secret', last4: '1111' }, passwordChangedAt: iso(9000), state: 'ACTIVE', lockReason: null, watchUntil: null, runId: RUN, simulated: true, createdAt: iso(9000) });
  await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated', runIds: [RUN], runId: RUN, simulated: true });
  const ing = createAtoIngestion({ getDb: () => db, getThresholds: () => ({}), log: () => {} });
  ingRef = ing;
  await ing.ingest(raw(1, {}));
  await ing.ingest(raw(2, { type: 'EMAIL_CHANGED', ts: iso(25), change: { field: 'email', after: 'slr-a1.new@example.test' } }));
  await ing.ingest(raw(3, { type: 'BANK_CHANGED', deviceFingerprint: 'fp-other', ts: iso(20), change: { field: 'bank', after: { token: 'btok_attacker_secret', last4: '9999' } } }));
  const runtime = { ingestionStatus: { enabled: true, reason: null }, ingestion: ing, schedulerStatus: { enabled: false, reason: 'disabled_by_env' }, scheduler: null };
  broken = { query: async () => { throw Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }); }, getById: async () => null };
  const app = express();
  app.use('/api/ato/security', createAtoSecurityRouter({ getDb: () => db, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  app.use('/broken', createAtoSecurityRouter({ getDb: () => broken, getRuntime: () => null, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  const brokenAll = { ...broken, getById: broken.query };
  app.use('/broken-all', createAtoSecurityRouter({ getDb: () => brokenAll, getRuntime: () => null, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  app.use('/failing', createAtoSecurityRouter({ getDb: () => ({ query: async () => { throw Object.assign(new Error('boom slr-a1@example.test'), { code: 'EX1' }); } }), getRuntime: () => null }));
  for (const [k, rt] of Object.entries(statusRuntimes)) app.use(`/rt-${k}`, createAtoSecurityRouter({ getDb: () => db, getRuntime: () => rt, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  app.use('/noadmin', createAtoSecurityRouter({ getDb: () => db, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => undefined }) }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());
const get = (path, admin) => fetch(base + path, { headers: admin ? { 'X-Safety-Admin-Token': admin } : {} });

describe('open routes carry aggregates only (R9)', () => {
  it('GET /status reports ingestion and scheduler without identity data', async () => {
    const body = await (await get('/api/ato/security/status')).json();
    expect(body.data.ingestion).toMatchObject({ enabled: true, reason: null, ingested: 3, topic: 'auth.events', groupId: 'ato-ingestion' });
    expect(body.data.scheduler).toEqual({ enabled: false, reason: 'disabled_by_env' });
    // the whitelist covers every key today's ingestion status() reports (nothing legitimate is dropped)
    expect(Object.keys(body.data.ingestion).sort()).toEqual(['enabled', 'reason', ...Object.keys(ingRef.status())].sort());
    expect(JSON.stringify(body)).not.toMatch(/SLR-|@|198\.19/);
  });
  it('GET /overview aggregates the window', async () => {
    const res = await get('/api/ato/security/overview?hours=2');
    const { data } = await res.json();
    expect(data).toMatchObject({ hours: 2, events: 3, scored: 3, runs: 1, byType: { LOGIN_SUCCESS: 1, EMAIL_CHANGED: 1, BANK_CHANGED: 1 } });
    expect(data.bands.high).toBe(1);
    expect(data.bandBounds).toEqual({ greyFrom: 31, highFrom: 66 });   // the bands these scores recorded (fallback thresholds here)
    expect(JSON.stringify(data)).not.toMatch(/SLR-|@|198\.19|AEV-|SES-|Mozilla|fp-/);
  });
  it('GET /overview defaults to 24 hours', async () => {
    const { data } = await (await get('/api/ato/security/overview')).json();
    expect(data.hours).toBe(24);
    expect(data.events).toBe(3);
  });
});

describe('GET /status passes through boot reasons (codes only)', () => {
  it('reports stopped, start_failed:<code> and scheduler_unavailable as given', async () => {
    expect((await (await get('/rt-stopped/status')).json()).data).toEqual({ ingestion: { enabled: false, reason: 'stopped' }, scheduler: { enabled: false, reason: 'stopped' } });
    expect((await (await get('/rt-failed/status')).json()).data).toEqual({ ingestion: { enabled: false, reason: 'start_failed:ECONNREFUSED' }, scheduler: { enabled: false, reason: 'scheduler_unavailable' } });
  });
  it('a scheduler that halted itself reports a reason instead of enabled:false with reason null', async () => {
    const { data } = await (await get('/rt-halted/status')).json();
    expect(data.scheduler).toMatchObject({ enabled: false, reason: 'halted:42P01', ticks: 2 });
  });
  it('only whitelisted status keys reach the open route; unknown future fields are dropped', async () => {
    const { data } = await (await get('/rt-extra/status')).json();
    expect(data.ingestion).toEqual({ enabled: true, reason: null, topic: 'auth.events', ingested: 5, rejectedBy: { ts: 2 }, latencyMs: { p50: 1, p95: 2, samples: 3 } });
    expect(data.scheduler).toEqual({ enabled: true, reason: null, ticks: 1 });
    expect(JSON.stringify(data)).not.toMatch(/@|LEAK|198\.19|<x>/);
  });
  it('a throwing ingestion status() degrades to a code (no message)', async () => {
    const res = await get('/rt-throwing/status');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.ingestion).toMatchObject({ enabled: true, reason: null, statusError: 'E_STATUS' });
    expect(JSON.stringify(body)).not.toContain('@');
  });
});

describe('admin routes', () => {
  it.each(['/sellers', '/sellers/SLR-A1/timeline', '/events'])('%s needs the admin token', async (p) => {
    expect((await get(`/api/ato/security${p}`)).status).toBe(401);
    expect((await get(`/api/ato/security${p}`, 'wrong')).status).toBe(401);
  });
  it('fails closed (503, no data) when no admin token is configured, and never echoes the given token', async () => {
    const res = await get('/noadmin/sellers', TOKEN);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('SLR-');
    expect(await (await get('/api/ato/security/sellers', 'wrong-token-value')).text()).not.toContain('wrong-token-value');
  });
  it('GET /sellers ranks by max score with masked contact data', async () => {
    const { data } = await (await get('/api/ato/security/sellers?hours=2', TOKEN)).json();
    expect(data.sellers).toEqual([expect.objectContaining({ sellerId: 'SLR-A1', maxBand: 'high', scored: 3, high: 1, simulated: true })]);
    expect(data.sellers[0].email).toMatch(/^s\*\*\*@example\.test$/);
    expect(JSON.stringify(data)).not.toMatch(/btok_|slr-a1@example|slr-a1\.new@|0142/);
  });
  it('GET /sellers?band filters by max band', async () => {
    expect((await (await get('/api/ato/security/sellers?hours=2&band=low', TOKEN)).json()).data.sellers).toEqual([]);
    expect((await (await get('/api/ato/security/sellers?hours=2&band=high&limit=1', TOKEN)).json()).data.sellers).toHaveLength(1);
  });
  it('GET /sellers/:id/timeline masks identity and journal values; device ids are short; no bank token anywhere', async () => {
    const res = await get('/api/ato/security/sellers/SLR-A1/timeline', TOKEN);
    const { data } = await res.json();
    expect(data.identity).toMatchObject({ sellerId: 'SLR-A1', email: 's***@example.test', phone: '***-**42', bank: '****9999' });
    expect(data.journal.map(j => [j.field, j.before, j.after])).toEqual([['email', 's***@example.test', 's***@example.test'], ['bank', '****1111', '****9999']]);
    expect(data.devices.every(d => d.deviceId.length === 12)).toBe(true);
    expect(data.sessions[0]).toMatchObject({ sessionId: 'SES-API-1', status: 'ACTIVE', city: 'Amsterdam' });
    expect(data.events[0]).toMatchObject({ type: 'BANK_CHANGED', ip: '198.19.0.7', change: { field: 'bank', after: '****9999' } });
    expect(data.scoreHistory.map(s => s.type)).toEqual(['LOGIN_SUCCESS', 'EMAIL_CHANGED', 'BANK_CHANGED']);
    expect(JSON.stringify(data)).not.toMatch(/btok_|slr-a1@example|slr-a1\.new@|0142|fp-api/);
  });
  it('validates the seller id and 404s for sellers outside any simulator run', async () => {
    const bad = await get('/api/ato/security/sellers/bad%20id/timeline', TOKEN);
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain('bad id');
    expect((await get('/api/ato/security/sellers/SLR-NONE/timeline', TOKEN)).status).toBe(404);
  });
  it('GET /events filters by band and type', async () => {
    const { data } = await (await get('/api/ato/security/events?hours=2&band=high', TOKEN)).json();
    expect(data.events.map(e => e.type)).toEqual(['BANK_CHANGED']);
    const t = await (await get('/api/ato/security/events?hours=2&type=EMAIL_CHANGED', TOKEN)).json();
    expect(t.data.events.map(e => e.eventId)).toEqual(['AEV-API-2']);
    expect(t.data.events[0].change).toEqual({ field: 'email', after: 's***@example.test' });
  });
  it('GET /events is newest first and bounded by limit', async () => {
    const { data } = await (await get('/api/ato/security/events?hours=2&limit=2', TOKEN)).json();
    expect(data.events.map(e => e.eventId)).toEqual(['AEV-API-3', 'AEV-API-2']);
  });
});

describe('invalid query parameters -> 400 without echoing the raw input', () => {
  it.each([
    ['/overview?hours=0', false], ['/overview?hours=721', false], ['/overview?hours=2.5', false], ['/overview?hours=%3Cscript%3E', false], ['/overview?hours=1&hours=2', false],
    ['/sellers?band=critical%3Cx%3E', true], ['/sellers?limit=0', true], ['/sellers?limit=201', true],
    ['/events?type=NOT_A_TYPE_%3Cx%3E', true], ['/events?band=nope', true], ['/events?limit=501', true], ['/events?hours=-1', true]
  ])('%s', async (p, admin) => {
    const res = await get(`/api/ato/security${p}`, admin ? TOKEN : null);
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ success: false });
    expect(text).not.toMatch(/<script>|<x>|NOT_A_TYPE|critical|nope|721|201|501|2\.5/);
  });
  it('the maximum page sizes are accepted', async () => {
    expect((await get('/api/ato/security/sellers?limit=200&hours=720', TOKEN)).status).toBe(200);
    expect((await get('/api/ato/security/events?limit=500&hours=1', TOKEN)).status).toBe(200);
  });
});

describe('failure modes', () => {
  it('missing migration 022 -> 503 migrationRequired; other errors -> code only', async () => {
    const r = await get('/broken/overview');
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ success: false, migrationRequired: true });
    expect((await (await get('/broken/status')).json()).data.ingestion).toEqual({ enabled: false, reason: 'not_started' });
    const f = await get('/failing/overview');
    expect(f.status).toBe(500);
    const body = await f.json();
    expect(body.error).toBe('ato_api_error:EX1');
    expect(JSON.stringify(body)).not.toContain('@');
  });
  it('admin routes answer 503 migrationRequired too', async () => {
    for (const p of ['/broken/sellers', '/broken/events', '/broken-all/sellers/SLR-A1/timeline']) {
      const r = await get(p, TOKEN);
      expect(r.status, p).toBe(503);
      expect((await r.json()).migrationRequired).toBe(true);
    }
  });
});

describe('createSingleFlightCache (I1)', () => {
  const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  it('concurrent gets of one key share a single in-flight load', async () => {
    const d = deferred();
    const load = vi.fn(() => d.promise);
    const c = createSingleFlightCache({ ttlMs: 20000, now: () => 0 });
    const a = c.get(24, load);
    const b = c.get(24, load);
    d.resolve({ v: 1 });
    expect(await a).toEqual({ v: 1 });
    expect(await b).toBe(await a);
    expect(load).toHaveBeenCalledTimes(1);
  });
  it('a value is reused within the TTL and reloaded after it', async () => {
    let t = 0;
    let n = 0;
    const load = vi.fn(async () => ++n);
    const c = createSingleFlightCache({ ttlMs: 20000, now: () => t });
    expect(await c.get(24, load)).toBe(1);
    t = 19999;
    expect(await c.get(24, load)).toBe(1);
    t = 20000;
    expect(await c.get(24, load)).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('keys are independent', async () => {
    const load = vi.fn(async () => 'x');
    const c = createSingleFlightCache({ ttlMs: 20000, now: () => 0 });
    await c.get(24, load);
    await c.get(720, load);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('a failed load is not cached: every waiting caller sees the error and the next get retries', async () => {
    const d = deferred();
    const load = vi.fn(() => d.promise);
    const c = createSingleFlightCache({ ttlMs: 20000, now: () => 0 });
    const a = c.get(24, load);
    const b = c.get(24, load);
    d.reject(Object.assign(new Error('db down'), { code: 'EX1' }));
    await expect(a).rejects.toMatchObject({ code: 'EX1' });
    await expect(b).rejects.toMatchObject({ code: 'EX1' });
    expect(c.size()).toBe(0);
    expect(await c.get(24, async () => 'ok')).toBe('ok');
    expect(load).toHaveBeenCalledTimes(1);
  });
  it('expired entries are pruned, so the map holds at most the live keys', async () => {
    let t = 0;
    const c = createSingleFlightCache({ ttlMs: 20000, now: () => t });
    for (let h = 1; h <= 5; h++) await c.get(h, async () => h);
    expect(c.size()).toBe(5);
    t = 30000;
    await c.get(6, async () => 6);
    expect(c.size()).toBe(1);
  });
});

describe('open GET /overview is cached per hours for 20 s (I1)', () => {
  const servers = [];
  afterAll(() => servers.forEach(s => s.close()));
  const mount = (query) => {
    let t = Date.parse('2026-12-12T10:00:00.000Z');
    const app = express();
    app.use(createAtoSecurityRouter({ getDb: () => ({ query }), getRuntime: () => null, now: () => t }));
    const srv = app.listen(0);
    servers.push(srv);
    const url = (p) => `http://127.0.0.1:${srv.address().port}${p}`;
    return { advance: (ms) => { t += ms; }, get: (p) => fetch(url(p)) };
  };
  // ATO-2: the cached load also reads the prevention tables; these checks count the auth_events reads (one per load)
  const authReads = (q) => q.mock.calls.filter(c => c[0] === 'auth_events').length;
  it('uses a 20 s TTL', () => { expect(OVERVIEW_TTL_MS).toBe(20000); });
  it('two concurrent calls for the same hours make one store read', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const query = vi.fn(() => gate.then(() => []));
    const m = mount(query);
    const pa = m.get('/overview?hours=24');
    const pb = m.get('/overview?hours=24');
    await vi.waitFor(() => expect(query).toHaveBeenCalled());
    await new Promise(r => setTimeout(r, 30));
    release();
    const [a, b] = await Promise.all([pa, pb]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await a.json()).data).toEqual((await b.json()).data);
    expect(authReads(query)).toBe(1);
  });
  it('a call within the TTL reuses the result; a call after it reads again; other hours read separately', async () => {
    const query = vi.fn(async () => []);
    const m = mount(query);
    expect((await m.get('/overview?hours=24')).status).toBe(200);
    m.advance(OVERVIEW_TTL_MS - 1);
    expect((await m.get('/overview?hours=24')).status).toBe(200);
    expect(authReads(query)).toBe(1);
    m.advance(1);
    const { data } = await (await m.get('/overview?hours=24')).json();
    expect(authReads(query)).toBe(2);
    expect(data.since).toBe(new Date(Date.parse('2026-12-12T10:00:20.000Z') - 24 * 3600e3).toISOString());
    await m.get('/overview?hours=720');
    expect(authReads(query)).toBe(3);
  });
  it('a failed read is not cached: the next call retries', async () => {
    let n = 0;
    const query = vi.fn(async () => { if (++n === 1) throw Object.assign(new Error('boom'), { code: 'EX1' }); return []; });
    const m = mount(query);
    const f = await m.get('/overview?hours=24');
    expect(f.status).toBe(500);
    expect((await f.json()).error).toBe('ato_api_error:EX1');
    expect((await m.get('/overview?hours=24')).status).toBe(200);
    expect(authReads(query)).toBe(2);
  });
  it('invalid hours never reach the cache or the store', async () => {
    const query = vi.fn(async () => []);
    const m = mount(query);
    expect((await m.get('/overview?hours=0')).status).toBe(400);
    expect((await m.get('/overview?hours=99999')).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
});
