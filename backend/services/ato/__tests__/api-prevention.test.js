// ATO-2 API (R9; plan ATO-2 ruling 18): open routes aggregates only (whitelisted status, cached overview), admin-only
// action records and kill chains; prevention aggregates degrade to null without migration 023 (and on any other error).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { IdentityStore } from '../identity-store.js';
import { createAtoSecurityRouter, PREVENTION_STATUS_KEYS, ACTIONS_PAGE_MAX, OVERVIEW_TTL_MS } from '../api.js';
import { summarizeActions, summarizeChains } from '../overview.js';
import { PayoutHoldStore, HOLD_LIST_WINDOW_MS } from '../payout-holds.js';
import { actionView } from '../api.js';

const TOKEN = 'ato2-admin';
const now = Date.parse('2026-12-13T10:00:00.000Z');
const ago = (min) => new Date(now - min * 60e3).toISOString();
const action = (n, policyId, outcome, mode, sellerId = 'SLR-A2', ts = ago(30)) => ({ actionId: `ACT-${String(n).padStart(20, '0')}`, policyId, policyVersion: 1, mode, action: 'STEP_UP', outcome, sellerId, sessionId: 'SES-A2-1', eventId: `AEV-A2-${n}`, eventType: 'LOGIN_SUCCESS', score: 50, effectiveBand: 'grey', chainScore: 20, killChainStage: 'ACCESS', weightsVersion: 'ato-weights-v2', reasonCodes: ['event_grey'], agentReview: { status: 'skipped', verdict: null, reason: 'hourly_cap' }, caseId: null, holdId: null, challengeId: null, ts, decidedAt: ts, runId: 'SIM-2-API', simulated: true });
const chain = (sellerId, stages, ts = ago(20)) => ({ chainId: `KC-${sellerId}`, sellerId, hits: stages.map(stage => ({ stage, ts, eventId: `AEV-${sellerId}-${stage}` })), stage: stages.at(-1), score: 60, reasons: stages.map(s => `stage_${s.toLowerCase()}`), startedAt: ts, lastEventTs: ts, runId: 'SIM-2-API', simulated: true });
// kill-chain-v2: a sensitive change before any ACCESS is context only -> stage NONE, score 0 (excluded from the funnel)
const preAccessOnly = (sellerId, ts = ago(15)) => ({ ...chain(sellerId, ['CASHOUT_SETUP'], ts), stage: 'NONE', score: 0, reasons: ['pre_access_context'] });
const hold = { holdId: 'HLD-00000000000000a2', sellerId: 'SLR-A2', eventId: 'AEV-A2-P', amount: 1200, status: 'HELD', heldAt: ago(60), expiresAt: '2026-12-20T09:00:00.000Z', initialExpiresAt: '2026-12-16T09:00:00.000Z', extendedUntil: '2026-12-20T09:00:00.000Z', caseId: 'CASE-ATO-0123456789AB', caseBound: false, releasedAt: null, releaseReason: null, releasedToLast4: null, actionId: 'ACT-00000000000000000003', policyId: 'TS-ATO-PAYOUT-HOLD', policyVersion: 1, mode: 'block', score: 85, weightsVersion: 'ato-weights-v4', killChainStage: 'CASHOUT', killChainVersion: 'kill-chain-v2', reasonCodes: ['chain_high'], runId: 'SIM-2-API', simulated: true };
let server, base, db;
const registry = { list: () => [{ policyId: 'TS-ATO-STEP-UP', mode: 'shadow' }, { policyId: 'TS-ATO-LOCK', mode: 'shadow' }, { policyId: 'TS-AGENT-PROMPT-INJECTION', mode: 'block' }] };
const runtime = {
  ingestionStatus: { enabled: true, reason: null }, ingestion: { status: () => ({ ingested: 3, preventionFailed: 0 }) },
  schedulerStatus: { enabled: false, reason: 'disabled_by_env' }, scheduler: null,
  preventionStatus: { enabled: true, reason: null },
  prevention: { status: () => ({ posture: 'registry', killSwitch: true, decided: 4, wouldHave: 4, applied: 0, failed: 0, reviews: { queued: 0, inFlight: 0, done: 1, skipped: 2 }, reviewSkippedBy: { hourly_cap: 2, 'agent_error:ERR': 0 }, lastSellerId: 'SLR-LEAK', lastEvent: { ip: '198.19.0.9' } }) }
};
const PREV = ['ato_actions', 'kill_chain_states', 'ato_payout_holds'];
const withFailing = (inner, tables, mkErr) => ({
  ...inner,
  query: async (t, ...rest) => { if (tables.includes(t)) throw mkErr(t); return inner.query(t, ...rest); },
  getById: async (t, ...rest) => { if (tables.includes(t)) throw mkErr(t); return inner.getById(t, ...rest); }
});

beforeAll(async () => {
  db = fakeQueryDb();
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-A2', email: 'slr-a2@example.test', phone: '+1-555-0199', mfa: { enabled: true, method: 'sms' }, bank: { token: 'btok_a2_0000001', last4: '4242' }, state: 'ACTIVE', runId: 'SIM-2-API', simulated: true });
  await db.insert('auth_events', 'event_id', 'AEV-A2-1', { eventId: 'AEV-A2-1', type: 'LOGIN_SUCCESS', sellerId: 'SLR-A2', sessionId: 'SES-A2-1', ip: '198.19.0.7', ts: ago(30), score: { value: 50, band: 'grey', weightsVersion: 'ato-weights-v2', computedMs: 1, bands: { greyFrom: 31, highFrom: 80 } }, runId: 'SIM-2-API', simulated: true });
  const acts = [action(1, 'TS-ATO-STEP-UP', 'would_have', 'shadow'), action(2, 'TS-ATO-STEP-UP', 'would_have', 'shadow', 'SLR-B2'), action(3, 'TS-ATO-PAYOUT-HOLD', 'would_have', 'shadow'), action(4, 'TS-ATO-LOCK', 'would_have', 'shadow'), action(5, 'TS-ATO-STEP-UP', 'would_have', 'shadow', 'SLR-OLD', ago(60 * 30))];
  for (const a of acts) await db.insert('ato_actions', 'action_id', a.actionId, a);
  for (const c of [chain('SLR-A2', ['ACCESS', 'CASHOUT_SETUP', 'CASHOUT']), chain('SLR-B2', ['CASHOUT_SETUP', 'CASHOUT']), chain('SLR-C2', ['PERSISTENCE']), preAccessOnly('SLR-D2')]) await db.insert('kill_chain_states', 'chain_id', c.chainId, c);
  await db.insert('ato_payout_holds', 'hold_id', hold.holdId, hold);
  const gone = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });
  const missing023 = withFailing(db, PREV, gone);
  const app = express();
  const mk = (getDb) => createAtoSecurityRouter({ getDb, getRuntime: () => runtime, getRegistry: () => registry, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => now });
  app.use('/api/ato/security', mk(() => db));
  app.use('/no023', mk(() => missing023));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());
const get = (path, admin) => fetch(base + path, { headers: admin ? { 'X-Safety-Admin-Token': admin } : {} });

describe('open routes (aggregates only)', () => {
  it('/status adds a whitelisted prevention component (unknown keys and ids dropped)', async () => {
    const body = await (await get('/api/ato/security/status')).json();
    expect(body.data.prevention).toMatchObject({ enabled: true, reason: null, posture: 'registry', killSwitch: true, decided: 4, wouldHave: 4, reviews: { queued: 0, inFlight: 0, done: 1, skipped: 2 }, reviewSkippedBy: { hourly_cap: 2 } });
    expect(body.data.ingestion.preventionFailed).toBe(0);
    expect(JSON.stringify(body)).not.toMatch(/SLR-LEAK|198\.19|lastSellerId|lastEvent/);
    for (const k of Object.keys(body.data.prevention)) expect(Object.hasOwn(PREVENTION_STATUS_KEYS, k), k).toBe(true);
  });
  it('/status prevention whitelist: injected extra fields and wrong-kind values never reach the open route', async () => {
    const rt = { ...runtime, prevention: { status: () => ({ posture: 'registry', killSwitch: 'yes', decided: 2, injectedExtra: 'slr-a2@example.test', lastFailureCode: 'has spaces <x>', holdsExpired: 'NaN-string', reviews: { done: 1, leak: 'SLR-X' } }) } };
    const app = express();
    app.use(createAtoSecurityRouter({ getDb: () => db, getRuntime: () => rt, getRegistry: () => registry, now: () => now }));
    const srv = app.listen(0);
    try {
      const { data } = await (await fetch(`http://127.0.0.1:${srv.address().port}/status`)).json();
      expect(data.prevention).toEqual({ enabled: true, reason: null, posture: 'registry', decided: 2, reviews: { done: 1 } });
    } finally { srv.close(); }
  });
  it('/overview adds actions by policy and outcome, the kill-chain funnel and the ATO policy modes, with no ids', async () => {
    const body = await (await get('/api/ato/security/overview?hours=24')).json();
    expect(body.data.prevention.actions).toEqual({ total: 4, byOutcome: { would_have: 4, flagged: 0, case_opened: 0, applied: 0 }, byPolicy: {
      'TS-ATO-STEP-UP': { would_have: 2, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 2 } },
      'TS-ATO-PAYOUT-HOLD': { would_have: 1, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 1 } },
      'TS-ATO-LOCK': { would_have: 1, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 1 } } }, truncated: false });
    // SLR-D2 (stage NONE, score 0: pre-access context only) is excluded from the funnel
    expect(body.data.prevention.killChain).toEqual({ chains: 3, withAccess: 1, funnel: { ACCESS: 1, PERSISTENCE: 1, CASHOUT_SETUP: 2, CASHOUT: 2 }, funnelFromAccess: { ACCESS: 1, PERSISTENCE: 0, CASHOUT_SETUP: 1, CASHOUT: 1 }, truncated: false });
    expect(body.data.prevention.modes).toEqual({ 'TS-ATO-STEP-UP': 'shadow', 'TS-ATO-LOCK': 'shadow' });
    expect(body.data.preventionMigrationRequired).toBe(false);
    expect(JSON.stringify(body.data.prevention)).not.toMatch(/ACT-|SLR-|SES-|KC-|AEV-|HLD-|CASE-|198\.19|example\.test/);
  });
  it('without migration 023 the overview still answers 200 with prevention null', async () => {
    const res = await get('/no023/overview?hours=24');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ prevention: null, preventionMigrationRequired: true, scored: 1 });
  });
});

describe('open /overview prevention degrades on ANY error and stays in the cached single-flight read (m1)', () => {
  const servers = [];
  afterAll(() => servers.forEach(s => s.close()));
  const mount = (getDb, opts = {}) => {
    let t = now;
    const app = express();
    app.use(createAtoSecurityRouter({ getDb, getRuntime: () => null, now: () => t, ...opts }));
    const srv = app.listen(0);
    servers.push(srv);
    return { advance: (ms) => { t += ms; }, get: (p) => fetch(`http://127.0.0.1:${srv.address().port}${p}`) };
  };
  it('a non-missing-table error in the prevention reads -> 200, prevention null, a code only (no message)', async () => {
    const failing = withFailing(db, ['ato_actions'], () => Object.assign(new Error('boom slr-a2@example.test'), { code: 'EX9' }));
    const res = await mount(() => failing).get('/overview?hours=24');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).data).toMatchObject({ prevention: null, preventionMigrationRequired: false, preventionError: 'EX9', scored: 1 });
    expect(text).not.toMatch(/boom|example\.test/);
  });
  it('a throwing registry still leaves the overview answering (modes {})', async () => {
    const res = await mount(() => db, { getRegistry: () => { throw new Error('registry down'); } }).get('/overview?hours=24');
    expect(res.status).toBe(200);
    expect((await res.json()).data.prevention.modes).toEqual({});
  });
  it('prevention reads happen inside the cached load: a second call within the TTL reads nothing', async () => {
    const spy = { ...db, query: vi.fn((...a) => db.query(...a)) };
    const m = mount(() => spy);
    await m.get('/overview?hours=24');
    const tables = () => spy.query.mock.calls.map(c => c[0]).sort();
    expect(tables()).toEqual(['ato_actions', 'ato_campaigns', 'ato_campaigns', 'auth_events', 'cases', 'kill_chain_states']);
    m.advance(OVERVIEW_TTL_MS - 1);
    await m.get('/overview?hours=24');
    expect(spy.query).toHaveBeenCalledTimes(6);
  });
});

describe('admin routes', () => {
  it('/actions needs the token, filters and returns action records (no contact data)', async () => {
    expect((await get('/api/ato/security/actions')).status).toBe(401);
    const body = await (await get('/api/ato/security/actions?hours=24&policyId=TS-ATO-STEP-UP', TOKEN)).json();
    expect(body.data.actions.map(a => a.actionId)).toEqual(['ACT-00000000000000000002', 'ACT-00000000000000000001'].sort().reverse());
    expect(body.data.actions[0]).toMatchObject({ policyId: 'TS-ATO-STEP-UP', mode: 'shadow', outcome: 'would_have', killChainStage: 'ACCESS', weightsVersion: 'ato-weights-v2', agentReview: { status: 'skipped', reason: 'hourly_cap' } });
    expect((await get('/api/ato/security/actions?outcome=bogus', TOKEN)).status).toBe(400);
    expect((await get('/api/ato/security/actions?policyId=TS-OTHER', TOKEN)).status).toBe(400);
    expect(JSON.stringify(body)).not.toMatch(/example\.test|btok_|198\.19/);
  });
  it('/actions pages with caps; invalid params answer 400 without echoing the input', async () => {
    const page = await (await get('/api/ato/security/actions?hours=24&limit=2', TOKEN)).json();
    expect(page.data.actions).toHaveLength(2);
    expect(page.data).toMatchObject({ hours: 24, limit: 2, hasMore: true });
    const all = await (await get('/api/ato/security/actions?hours=720', TOKEN)).json();
    expect(all.data.actions.map(a => a.actionId)).toContain('ACT-00000000000000000005');
    expect(all.data.hasMore).toBe(false);
    const offs = await (await get('/api/ato/security/actions?hours=24&limit=2&offset=2', TOKEN)).json();
    expect(offs.data.actions.map(a => a.actionId)).toEqual(['ACT-00000000000000000002', 'ACT-00000000000000000001']);
    expect(offs.data.hasMore).toBe(false);
    const no023 = await get('/no023/actions', TOKEN);
    expect(no023.status).toBe(503);
    expect(await no023.json()).toEqual({ success: false, error: 'ATO prevention tables missing: apply migration 023', migrationRequired: true });
    for (const q of [`limit=${ACTIONS_PAGE_MAX + 1}`, 'limit=0', 'hours=721', 'hours=abc', 'outcome=<script>evil', 'policyId=TS-ATO-STEP-UP&policyId=TS-ATO-LOCK']) {
      const res = await get(`/api/ato/security/actions?${q}`, TOKEN);
      expect(res.status, q).toBe(400);
      expect(await res.text(), q).not.toMatch(/script|evil|abc|721|TS-ATO/);
    }
  });
  it('the seller timeline adds the seller\'s action records, kill chain and payout holds (effective + initial expiry)', async () => {
    const body = await (await get('/api/ato/security/sellers/SLR-A2/timeline', TOKEN)).json();
    expect(body.data.actions.map(a => a.policyId).sort()).toEqual(['TS-ATO-LOCK', 'TS-ATO-PAYOUT-HOLD', 'TS-ATO-STEP-UP']);
    expect(body.data.killChain).toMatchObject({ stage: 'CASHOUT', score: 60, hits: [{ stage: 'ACCESS' }, { stage: 'CASHOUT_SETUP' }, { stage: 'CASHOUT' }] });
    expect(body.data.holds).toEqual([{ holdId: 'HLD-00000000000000a2', status: 'HELD', amount: 1200, heldAt: hold.heldAt, expiresAt: '2026-12-20T09:00:00.000Z', initialExpiresAt: '2026-12-16T09:00:00.000Z', extendedUntil: '2026-12-20T09:00:00.000Z', caseId: 'CASE-ATO-0123456789AB', caseBound: false, releasedAt: null, releaseReason: null, releasedToLast4: null, actionId: 'ACT-00000000000000000003', policyId: 'TS-ATO-PAYOUT-HOLD', policyVersion: 1, mode: 'block', score: 85, killChainStage: 'CASHOUT', reasonCodes: ['chain_high'] }]);
    expect(JSON.stringify(body.data)).not.toMatch(/slr-a2@example|btok_|0199/);
    const no023 = await (await get('/no023/sellers/SLR-A2/timeline', TOKEN)).json();
    expect(no023.data).toMatchObject({ actions: [], killChain: null, holds: [] });
  });
});

describe('summaries', () => {
  it('summarizeChains counts each stage present in the window, and the funnel from ACCESS', () => {
    expect(summarizeChains([]).funnel).toEqual({ ACCESS: 0, PERSISTENCE: 0, CASHOUT_SETUP: 0, CASHOUT: 0 });
    expect(summarizeActions([{ policyId: 'P', outcome: 'weird', mode: 'shadow' }]).byOutcome).toEqual({ would_have: 0, flagged: 0, case_opened: 0, applied: 0 });
  });
  it('summarizeChains excludes stage NONE / score 0 chains; funnelFromAccess counts only stages at or after ACCESS', () => {
    const late = { stage: 'CASHOUT', score: 70, hits: [{ stage: 'CASHOUT_SETUP', ts: '2026-12-13T08:00:00.000Z' }, { stage: 'ACCESS', ts: '2026-12-13T09:00:00.000Z' }, { stage: 'CASHOUT', ts: '2026-12-13T09:10:00.000Z' }] };
    const out = summarizeChains([preAccessOnly('SLR-Z'), { ...preAccessOnly('SLR-Y'), stage: 'CASHOUT_SETUP' }, late]);
    // the second is stage-labelled but score 0 -> excluded too
    expect(out).toEqual({ chains: 1, withAccess: 1, funnel: { ACCESS: 1, PERSISTENCE: 0, CASHOUT_SETUP: 1, CASHOUT: 1 }, funnelFromAccess: { ACCESS: 1, PERSISTENCE: 0, CASHOUT_SETUP: 0, CASHOUT: 1 }, truncated: false });
  });
});

describe('fix round 1', () => {
  it('PayoutHoldStore.listBySeller bounds heldAt in its WHERE (default 30-day window, injectable), newest first', async () => {
    const hdb = fakeQueryDb();
    const mk = (id, heldAt) => ({ ...hold, holdId: id, heldAt });
    for (const h of [mk('HLD-old', ago(60 * 24 * 31)), mk('HLD-mid', ago(60 * 24 * 5)), mk('HLD-new', ago(60))]) await hdb.insert('ato_payout_holds', 'hold_id', h.holdId, h);
    const store = new PayoutHoldStore({ getDb: () => hdb, clock: () => now });
    expect(HOLD_LIST_WINDOW_MS).toBe(30 * 86400e3);
    expect((await store.listBySeller('SLR-A2')).map(h => h.holdId)).toEqual(['HLD-new', 'HLD-mid']);
    const q = hdb.calls.filter(c => c.op === 'query' && c.table === 'ato_payout_holds').at(-1);
    expect(q.where).toBe("data->>'sellerId' = ? AND data->>'heldAt' >= ?");
    expect(q.params).toEqual(['SLR-A2', new Date(now - HOLD_LIST_WINDOW_MS).toISOString()]);
    expect((await store.listBySeller('SLR-A2', { sinceIso: ago(60 * 24 * 40), limit: 2 })).map(h => h.holdId)).toEqual(['HLD-new', 'HLD-mid']);
    expect((await store.listBySeller('SLR-A2', { sinceIso: ago(60 * 24 * 40) })).map(h => h.holdId)).toEqual(['HLD-new', 'HLD-mid', 'HLD-old']);
  });
  it('actionView keeps only code-shaped reason codes and review codes (defence in depth)', () => {
    const v = actionView({ ...action(9, 'TS-ATO-LOCK', 'flagged', 'flag'), reasonCodes: ['event_grey', 'mail a@example.test', 7], agentReview: { status: 'done', verdict: 'free text verdict', reason: 'hourly_cap' } });
    expect(v.reasonCodes).toEqual(['event_grey']);
    expect(v.agentReview).toEqual({ status: 'done', verdict: null, reason: 'hourly_cap' });
  });
});
