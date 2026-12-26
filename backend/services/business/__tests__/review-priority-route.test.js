// seller plan S3 Task 3: the review priority through the real routes, with the statements on SQLite. It is made after both assessments, again after a change of
// details, reaches a page through its view only, and changes nothing else.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { KEY, sqliteDb } from '../../seller-risk/links/__tests__/helpers/sqlite-db.js';

const state = vi.hoisted(() => ({ t: null, log: [], seen: [], agent: null, mode: 'on', honestMs: 0 }));
const isSellers = (t) => t === 'sellers';
const write = async (t, _k, id, data) => { state.log.push([t, id, JSON.stringify(data)]); if (isSellers(t)) state.t.put(id, data); return { changes: 1 }; };
vi.mock('../../../shared/common/database.js', () => ({ db_ops: {
  insert: (...a) => write(...a), update: (...a) => write(...a), count: async () => 0,
  getAll: async (t) => (isSellers(t) ? state.t.sqlite.prepare('SELECT seller_id FROM sellers ORDER BY seller_id').all().map(({ seller_id: id }) => ({ data: state.t.row(id) })) : []),
  getById: async (t, k, id) => (isSellers(t) ? state.t.db.getById(t, k, id) : null),
  raw: async (sql, p) => (/seller_fingerprints|FROM sellers /.test(sql) ? state.t.db.raw(sql, p) : []),
  run: async (sql, p) => {
    // the statement of S1 names a field inside another one, in the words of Postgres only
    if (sql.includes("'{honestAssessment}'")) { await new Promise(r => setTimeout(r, state.honestMs)); state.t.put(p[1], { ...state.t.row(p[1]), honestAssessment: JSON.parse(p[0]) }); return { changes: 1 }; }
    if (sql.includes("'{reviewPriority}'") && state.mode === 'fail') throw Object.assign(new Error('value 918273645'), { code: '57P01' });
    return state.t.db.run(sql, p);
  },
} }));
vi.mock('../../../shared/common/database-factory.js', async (original) => ({ ...(await original()), getDbBackendType: () => 'postgres' }));
vi.mock('../../../agents/index.js', () => ({ sellerOnboarding: { agentId: 'A', name: 'A', evaluateSeller: (...a) => { state.seen.push(structuredClone(a)); return state.agent(...a); }, tools: new Map() } }));
vi.mock('../seller-onboarding/id-verification.js', () => ({ verifyIdWorkflow: async () => ({}) }));
vi.mock('../seller-onboarding/test-connections.js', () => ({ createTestSellersWithConnections: async () => [] }));
vi.mock('../../../streaming/streaming-factory.js', () => ({ getStreamingBackend: async () => ({ produce: (...a) => { state.log.push(['stream', JSON.stringify(a)]); } }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: (e) => { state.log.push(['risk', JSON.stringify(e)]); } }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (...a) => { state.log.push(['publish', JSON.stringify(a)]); } }) }));
vi.mock('../../seller-risk/detection/record.js', async (original) => { const real = await original(); return { ...real, recordReviewPriority: (run) => (state.mode === 'off' ? undefined : real.recordReviewPriority(run)) }; });
const { default: router } = await import('../seller-onboarding/index.js');
const { renewHonestAssessment } = await import('../../seller-risk/record.js');
const { checkResult } = await import('../../seller-risk/checks/result.js');

let server, base, warn;
const nativeFetch = globalThis.fetch;
const send = async (method, path, body) => { const r = await nativeFetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
beforeAll(() => { const app = express(); app.use(express.json()); app.use(router); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(() => server.close());
beforeEach(() => {
  Object.assign(state, { t: sqliteDb(), log: [], seen: [], mode: 'on', honestMs: 0, agent: async () => ({ chainOfThought: [], result: { decision: { action: 'REVIEW', confidence: 0.9, reason: 'r' }, overallRisk: { score: 40 }, riskFactors: [], reasoning: 'why', evidence: [] } }) });
  state.t.sqlite.exec("ALTER TABLE sellers ADD COLUMN created_at TEXT DEFAULT '2026-12-01T00:00:00.000Z'");
  state.t.put = (id, data = {}) => state.t.sqlite.prepare('INSERT INTO sellers (seller_id, data) VALUES (?, ?) ON CONFLICT (seller_id) DO UPDATE SET data = excluded.data').run(id, JSON.stringify({ sellerId: id, status: 'ACTIVE', ...data }));
  vi.stubEnv('PAYMENTS_HASH_KEY', KEY); vi.stubEnv('EVAL_INTERVAL', '1000000');
  for (const m of ['log', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { state.t.sqlite.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const TAX = { taxId: '918273645' };
const BODY = { businessName: 'Bluebird Toys', country: 'GB', ...TAX };
const row = (id) => state.t.row(id);
const priorityOf = (id) => row(id).reviewPriority;
const signUp = async (sellerId, body = BODY) => { expect((await send('POST', '/sellers', { ...body, sellerId })).status).toBe(202); await vi.waitFor(() => expect(row(sellerId).honestAssessment).toBeDefined()); await settle(); };
const settle = () => new Promise(r => setTimeout(r, 40));
const page = async (id) => (await send('GET', `/sellers/${id}/honest-assessment`)).body.data;

describe('the review priority', () => {
  it('is made at sign-up from both assessments, and the page gets the view', async () => {
    await signUp('SLR1'); await send('PATCH', '/sellers/SLR1/status', { status: 'BLOCKED', reason: 'r' });
    await signUp('SLR2');
    const { honestAssessment: honest, linkAssessment: links, status } = row('SLR2');
    expect(status).toBe('UNDER_REVIEW');
    expect(priorityOf('SLR2')).toMatchObject({ priority: 'high', items: [{ code: 'linked_to_blocked', points: 17 }], madeFrom: { checks: { at: honest.at }, links: { at: links.at } } });
    expect((await page('SLR2')).priority).toMatchObject({ state: 'current', priority: 'high', reasons: [{ code: 'linked_to_blocked', side: 'against', points: 17 }] });
    expect(priorityOf('SLR1')).toMatchObject({ priority: 'normal', notes: ['too_little_known'] });
  });
  it('waits for the honest assessment, however long that takes', async () => {
    state.honestMs = 60;
    await signUp('SLR1');
    expect(priorityOf('SLR1').madeFrom.checks.at).toBe(row('SLR1').honestAssessment.at);
  });
  it('is made again after a change of details; other changes leave it', async () => {
    await signUp('SLR1'); await signUp('SLR2', { ...BODY, taxId: '555443322' });
    await send('PATCH', '/sellers/SLR1/status', { status: 'BLOCKED', reason: 'r' });
    const first = priorityOf('SLR2');
    expect(first.priority).toBe('normal');
    await send('PUT', '/sellers/SLR2', { businessCategory: 'BOOKS' }); await settle();
    expect(priorityOf('SLR2')).toEqual(first);
    await send('PUT', '/sellers/SLR2', TAX); await settle();
    expect(priorityOf('SLR2')).toMatchObject({ priority: 'high', madeFrom: { links: { at: row('SLR2').linkAssessment.at }, checks: first.madeFrom.checks } });
  });
  it('a run that failed leaves none, and a seller from before has none on the page', async () => {
    state.agent = async () => { throw new Error('llm down'); };
    await send('POST', '/sellers', { ...BODY, sellerId: 'SLR1' }); await settle();
    expect(row('SLR1')).toMatchObject({ status: 'EVALUATION_FAILED', linkAssessment: { status: 'done' } });
    expect(row('SLR1')).not.toHaveProperty('reviewPriority');
    expect(await page('SLR1')).not.toHaveProperty('priority');
  });
  it('is in no other answer, event or input of the agent, and cannot be sent', async () => {
    await signUp('SLR1');
    await signUp('SLR1', { ...BODY, reviewPriority: 'FORGED' });
    expect(priorityOf('SLR1').version).toBe('seller-priority-v1');
    const answers = [];
    for (const [method, path, body] of [['GET', '/sellers'], ['GET', '/sellers/SLR1'], ['PUT', '/sellers/SLR1', { phone: '1', reviewPriority: 'FORGED' }], ['PATCH', '/sellers/SLR1/status', { status: 'ACTIVE' }], ['GET', '/stats'], ['GET', '/sellers/SLR1/kyc'], ['GET', '/sellers/SLR1/agent-evaluation']]) answers.push((await send(method, path, body)).body);
    await settle();
    expect(answers.every(a => a.success)).toBe(true);
    expect(priorityOf('SLR1').version).toBe('seller-priority-v1');
    const others = state.log.filter(([t]) => t !== 'sellers');
    expect(JSON.stringify([answers, others, state.seen])).not.toMatch(/reviewPriority|seller-priority|FORGED/);
  });
  it('without it, and when it fails, everything else is the same; the log has the code only', async () => {
    const play = async (mode) => {
      state.t.sqlite.exec('DELETE FROM sellers; DELETE FROM seller_fingerprints'); Object.assign(state, { mode, log: [], seen: [] });
      await signUp('SLR1');
      const { reviewPriority, ...rest } = row('SLR1');
      return [reviewPriority?.priority, JSON.stringify([rest, state.log.map(l => l.map(x => String(x).replace(/,"reviewPriority":\{.*?\}\}\}/, ''))), state.seen]).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T').replace(/ONB-\w+-\w+/g, 'ONB')];
    };
    const [none, without] = await play('off');
    expect([none, ...await play('on')]).toEqual([undefined, 'normal', without]);
    warn.mockClear();
    expect(await play('fail')).toEqual([undefined, without]);
    expect(warn.mock.calls.filter(([a]) => a.startsWith('[ReviewPriority]'))).toEqual([['[ReviewPriority] not recorded:', '57P01']]);
  });
});

describe('an outside answer and a change of details', () => {
  it('the page and the list stop calling the priority current, with links and priority made again', async () => {
    await signUp('SLR1', { ...BODY, name: 'Ann Invented', country: 'US', routingNumber: '110000000', accountNumber: '1111222233' });
    const answer = checkResult({ check: 'bank', outcome: 'confirmed', reason: 'verified', basis: 'provider', source: 'plaid', simulated: false, checkedAt: '2026-12-26T10:00:00.000Z', facts: { ownershipMatch: true } });
    const db = { ...state.t.db, run: async (sql, p) => { if (!sql.includes("'{honestAssessment}'")) return state.t.db.run(sql, p); state.t.put(p[1], { ...row(p[1]), honestAssessment: JSON.parse(p[0]) }); return { changes: 1 }; } };
    expect(await renewHonestAssessment({ db, sellerId: 'SLR1', answersFor: async () => [answer], key: KEY, isPostgres: () => true })).toBe('renewed');
    const states = async () => [(await page('SLR1')).priority, (await send('GET', '/sellers-to-review')).body.data.sellers[0]].map(({ state: s, older }) => [s, older]);
    expect(await states()).toEqual([['current', []], ['current', []]]);
    await send('PUT', '/sellers/SLR1', { accountNumber: '9999888877' }); await settle();
    expect(priorityOf('SLR1').madeFrom.links.at).toBe(row('SLR1').linkAssessment.at);   // made again, but from the answer about the old account
    const older = ['outdated', ['answer_dropped', 'checks_before_change']];
    expect(await states()).toEqual([older, older]);
  });
});

describe('GET /sellers-to-review', () => {
  it('gives the waiting sellers by time of sign-up, each with its place by priority, from two questions for all of them', async () => {
    await signUp('SLR1'); await send('PATCH', '/sellers/SLR1/status', { status: 'BLOCKED', reason: 'r' });
    await signUp('SLR3', { ...BODY, taxId: '555443322' }); await signUp('SLR4');
    state.t.put('SLR0', { status: 'UNDER_REVIEW', email: 'ann@example.com', businessName: 'Old Shop' });
    state.t.put('SLR9', { status: 'EVALUATION_FAILED' });
    for (const [id, day] of [['SLR0', 3], ['SLR3', 2], ['SLR4', 1]]) state.t.sqlite.prepare('UPDATE sellers SET created_at = ? WHERE seller_id = ?').run(`2026-12-0${day}T00:00:00.000Z`, id);
    state.t.log.length = 0;
    const { status, body } = await send('GET', '/sellers-to-review');
    expect(status).toBe(200);
    expect([body.data.more, body.data.evaluationFailed]).toEqual([false, 1]);
    expect(body.data.sellers.map(s => [s.sellerId, s.group, s.state, s.place, s.reasons])).toEqual([['SLR4', 'high', 'current', 1, ['linked_to_blocked']], ['SLR3', 'normal', 'current', 2, []], ['SLR0', 'none', 'not_assessed', 3, []]]);
    expect(Object.keys(body.data.sellers[0]).sort()).toEqual(['businessName', 'group', 'notes', 'older', 'place', 'reasons', 'renewed', 'sellerId', 'signedUpAt', 'simulated', 'state']);
    expect(JSON.stringify(body)).not.toMatch(/ann@|918273645|seller-honest|"sum"/);
    expect(state.t.log).toHaveLength(2);
  });
  it('a question that failed is an error without the words of the database, not an empty list', async () => {
    state.t.db.raw = async () => { throw new Error('value 918273645'); };
    expect(await send('GET', '/sellers-to-review')).toEqual({ status: 500, body: { success: false, error: 'The list could not be read.' } });
  });
});
