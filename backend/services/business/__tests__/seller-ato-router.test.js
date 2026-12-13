// Seller-ATO router (spec §9 fixes 3 and 5; R1): new paginated GET /, /evaluate unchanged, dead helper removed.
// db_ops, the agent, emitRiskEvent and the event bus are stubbed (no network, no LLM).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import { readFileSync } from 'fs';

const state = vi.hoisted(() => ({ tables: new Map(), emitted: [], agentResult: null, failGetAll: null, failInsert: null, failUpdateOnBlocked: false }));
const table = (t) => { if (!state.tables.has(t)) state.tables.set(t, new Map()); return state.tables.get(t); };
const rec = vi.hoisted(() => ({ calls: [], impl: async () => ({ status: 'skipped', reason: 'ingestion_off' }) }));
vi.mock('../../ato/evaluate.js', () => ({ getEvaluateRecorder: () => ({ record: (body) => { rec.calls.push(body); return rec.impl(body); } }) }));
vi.mock('../../../shared/common/database.js', () => ({
  db_ops: {
    getAll: async (t, limit = 100, offset = 0) => { if (state.failGetAll) throw state.failGetAll; return [...table(t).values()].reverse().slice(offset, offset + limit).map(data => ({ data })); },
    getById: async (t, _pk, id) => (table(t).has(id) ? { data: table(t).get(id) } : null),
    insert: async (t, _pk, id, data) => { if (state.failInsert === t) throw Object.assign(new Error('insert failed a@b.com'), { code: 'ECONNRESET' }); table(t).set(id, data); },
    update: async (t, _pk, id, data) => { if (state.failUpdateOnBlocked && data.outcome === 'BLOCKED') throw new Error('update failed'); table(t).set(id, data); },
    count: async (t) => table(t).size
  }
}));
vi.mock('../../../agents/specialized/ato-detection-agent.js', () => ({ getATODetectionAgent: () => ({ reason: async () => state.agentResult }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: (e) => { state.emitted.push(e); } }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {} }) }));

const { default: atoRouter } = await import('../seller-ato/index.js');
let server, base;
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };

beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use('/api/ato', atoRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/ato`;
});
afterAll(() => server.close());
beforeEach(() => { state.tables.clear(); state.emitted.length = 0; state.failGetAll = null; state.failInsert = null; state.failUpdateOnBlocked = false; rec.calls.length = 0; rec.impl = async () => ({ status: 'skipped', reason: 'ingestion_off' }); });

describe('GET /api/ato (fix 3)', () => {
  it('returns paginated summaries without device or location fields', async () => {
    for (let i = 1; i <= 3; i++) {
      table('ato_events').set(`ATO-${i}`, { eventId: `ATO-${i}`, sellerId: 'SLR-1', eventType: 'LOGIN_ATTEMPT', riskLevel: 'LOW', riskScore: i, outcome: 'ALLOWED', timestamp: `2026-12-0${i}T00:00:00.000Z`, deviceInfo: { fingerprint: 'FP-SECRET' }, location: { ip: '10.0.0.1' } });
    }
    const res = await fetch(`${base}?limit=2&offset=0`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.pagination).toEqual({ limit: 2, offset: 0, total: 3 });
    expect(body.data.map(e => e.eventId)).toEqual(['ATO-3', 'ATO-2']);
    expect(Object.keys(body.data[0]).sort()).toEqual(['eventId', 'eventType', 'outcome', 'riskLevel', 'riskScore', 'sellerId', 'timestamp']);
    expect(JSON.stringify(body)).not.toMatch(/FP-SECRET|10\.0\.0\.1/);
  });
  it('a failure answers 500 with a fixed code-only error (never error.message) and logs only the code (m7)', async () => {
    state.failGetAll = Object.assign(new Error('connect ECONNREFUSED postgres://u:hunter2@db seller a@b.com'), { code: 'ECONNREFUSED' });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await fetch(base);
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toEqual({ success: false, error: 'ato_list_error:ECONNREFUSED' });
      expect(spy).toHaveBeenCalledWith('[ATOService] list failed: ECONNREFUSED');
      expect(JSON.stringify(spy.mock.calls)).not.toMatch(/hunter2|a@b\.com/);
    } finally { spy.mockRestore(); }
  });
  it('clamps limit and offset', async () => {
    const body = await (await fetch(`${base}?limit=9999&offset=-5`)).json();
    expect(body.pagination).toMatchObject({ limit: 200, offset: 0 });
  });
});

describe('POST /api/ato/evaluate is unchanged (R1)', () => {
  it('answers 202 with the same keys and still records the decision, risk event and case', async () => {
    table('sellers').set('SLR-1', { sellerId: 'SLR-1' });
    state.agentResult = { result: { recommendation: { action: 'BLOCK', reason: 'r' }, overallRisk: { score: 82 }, reasoning: 'why', agentId: 'ATO_DETECTION' } };
    const res = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-1', eventType: 'LOGIN_ATTEMPT', deviceInfo: { fingerprint: 'f' }, location: { country: 'US' } }) });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['correlationId', 'eventId', 'message', 'status', 'success']);
    expect(body.status).toBe('EVALUATING');
    await flush();
    const ev = table('ato_events').get(body.eventId);
    expect(ev).toMatchObject({ outcome: 'BLOCKED', riskLevel: 'CRITICAL', riskScore: 82 });
    expect(state.emitted).toEqual([expect.objectContaining({ sellerId: 'SLR-1', domain: 'ato', eventType: 'ATO_BLOCKED', riskScore: 82 })]);
    expect([...table('cases').values()]).toEqual([expect.objectContaining({ entityId: body.eventId, decision: 'BLOCK', priority: 'CRITICAL' })]);
  });
  it('ATO-2 thin wrapper: after the unchanged 202 it hands the body to the auth-event recorder once', async () => {
    table('sellers').set('SLR-1', { sellerId: 'SLR-1' });
    state.agentResult = { result: { recommendation: { action: 'ALLOW', reason: 'r' }, overallRisk: { score: 10 }, reasoning: 'ok', agentId: 'ATO_DETECTION' } };
    const body = { sellerId: 'SLR-1', eventType: 'LOGIN_ATTEMPT', deviceInfo: { fingerprint: 'f' }, location: { country: 'US' } };
    const res = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(res.status).toBe(202);
    expect(Object.keys(await res.json()).sort()).toEqual(['correlationId', 'eventId', 'message', 'status', 'success']);
    await flush();
    expect(rec.calls).toEqual([body]);
    expect([...table('ato_events').values()][0]).toMatchObject({ outcome: 'ALLOWED' });
  });
  it('a failing recorder never changes the response or the agent path', async () => {
    table('sellers').set('SLR-1', { sellerId: 'SLR-1' });
    rec.impl = async () => { throw new Error('boom'); };
    state.agentResult = { result: { recommendation: { action: 'BLOCK', reason: 'r' }, overallRisk: { score: 82 }, reasoning: 'why', agentId: 'ATO_DETECTION' } };
    const res = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-1', eventType: 'LOGIN' }) });
    expect(res.status).toBe(202);
    await flush();
    expect([...table('cases').values()]).toHaveLength(1);
  });
  it('no recorder call for an unknown seller (404 first)', async () => {
    await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'NOPE' }) });
    expect(rec.calls).toEqual([]);
  });
  it('404s for an unknown seller', async () => {
    const res = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'NOPE' }) });
    expect(res.status).toBe(404);
  });
});

describe('dead code (fix 5)', () => {
  it('performATOEvaluation is gone', () => {
    expect(readFileSync(new URL('../seller-ato/index.js', import.meta.url), 'utf8')).not.toContain('performATOEvaluation');
  });
});

describe('POST /evaluate REVIEW mapping (plan ATO-3 R10a)', () => {
  it('agent REVIEW -> PENDING_REVIEW, ATO_REVIEW risk event and a review case; BLOCK unchanged', async () => {
    table('sellers').set('SLR-RV', { sellerId: 'SLR-RV' });
    state.agentResult = { result: { recommendation: { action: 'REVIEW', reason: 'needs a human' }, overallRisk: { score: 55 } } };
    const r = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-RV', eventType: 'LOGIN_ATTEMPT' }) });
    expect(r.status).toBe(202);
    const { eventId } = await r.json();
    await flush();
    expect(table('ato_events').get(eventId)).toMatchObject({ outcome: 'PENDING_REVIEW', riskAssessment: expect.objectContaining({ decision: 'REVIEW' }) });
    expect(state.emitted.at(-1)).toMatchObject({ eventType: 'ATO_REVIEW' });
    expect([...table('cases').values()]).toEqual([expect.objectContaining({ checkpoint: 'ATO_DETECTION', decision: 'REVIEW', entityId: eventId, status: 'OPEN' })]);
    state.agentResult = { result: { recommendation: { action: 'BLOCK' }, overallRisk: { score: 90 } } };
    const r2 = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-RV', eventType: 'LOGIN_ATTEMPT' }) });
    const { eventId: e2 } = await r2.json();
    await flush();
    expect(table('ato_events').get(e2).outcome).toBe('BLOCKED');
  });
});

describe('POST /evaluate DB failure handling (ATO-3 task 13 fix round 1)', () => {
  const post = (b) => fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  it('a failed cases insert on REVIEW keeps PENDING_REVIEW and logs a code only', async () => {
    table('sellers').set('SLR-F', { sellerId: 'SLR-F' });
    state.failInsert = 'cases';
    const errs = []; const spy = vi.spyOn(console, 'error').mockImplementation((...a) => errs.push(a.join(' ')));
    const rejections = []; const onRej = (e) => rejections.push(e); process.on('unhandledRejection', onRej);
    try {
      state.agentResult = { result: { recommendation: { action: 'REVIEW' }, overallRisk: { score: 55 } } };
      const { eventId } = await (await post({ sellerId: 'SLR-F', eventType: 'LOGIN' })).json();
      await flush();
      expect(table('ato_events').get(eventId).outcome).toBe('PENDING_REVIEW');
      expect(errs.join('\n')).not.toContain('a@b.com');
      expect(errs.join('\n')).toContain('ECONNRESET');
      expect(rejections).toEqual([]);
    } finally { process.off('unhandledRejection', onRej); spy.mockRestore(); }
  });
  it('a second DB failure inside the agent-error handler raises no unhandled rejection', async () => {
    table('sellers').set('SLR-G', { sellerId: 'SLR-G' });
    state.failUpdateOnBlocked = true;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rejections = []; const onRej = (e) => rejections.push(e); process.on('unhandledRejection', onRej);
    try {
      state.agentResult = null; // agent returns nothing -> reading .result throws -> .catch path
      await post({ sellerId: 'SLR-G', eventType: 'LOGIN' });
      await flush();
      expect(rejections).toEqual([]);
    } finally { process.off('unhandledRejection', onRej); spy.mockRestore(); }
  });
});
