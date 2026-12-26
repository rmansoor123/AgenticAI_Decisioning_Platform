// Buyer risk B3b-1: the decision of a person through the real routers, on a SQLite in memory that runs the real statements.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';

const TOKEN = 'admin-token-for-tests';
const state = vi.hoisted(() => { process.env.SAFETY_ADMIN_TOKEN = 'admin-token-for-tests'; return { world: null }; });
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: new Proxy({}, { get: (_t, name) => (...a) => state.world.db[name](...a) }) }));
vi.mock('../../../shared/common/database-factory.js', async (original) => ({ ...(await original()), getDbBackendType: () => 'postgres' }));
const published = vi.hoisted(() => []);
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type) => { published.push(type); }, emit: () => {}, subscribe: () => {} }) }));
const { addCase, addState, createWorld, idOfState } = await import('../../buyer-risk/review/__tests__/helpers/world.js');
const { default: buyerRouter } = await import('../buyer-trust/index.js');
const { default: returnsRouter } = await import('../returns/index.js');
const { NAME_MAX, REASON_MAX } = await import('../buyer-decisions.js');

let server, base, world;
beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use('/buyer', buyerRouter); app.use('/returns', returnsRouter);
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());
beforeEach(() => { world = state.world = createWorld(); published.length = 0; vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); delete process.env.BUYER_DB_TIMEOUT_MS; });

async function call(method, path, body, headers = { 'x-safety-admin-token': TOKEN }) {
  const r = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json() };
}
const KINDS = [
  { table: 'returns', key: 'return_id', path: '/returns', approve: 'APPROVED', refuse: 'DENIED', review: 'UNDER_REVIEW', open: 'UNDER_INVESTIGATION', proposal: 'INVESTIGATE' },
  { table: 'buyer_checks', key: 'check_id', path: '/buyer', approve: 'APPROVE', refuse: 'RESTRICT', review: 'FLAG', open: 'FLAG', proposal: 'FLAG' },
];
const each = describe.each(KINDS.map(k => [k.table, k]));

each('%s: a decision', (_name, k) => {
  const rowOf = (id) => world.get(k.table, k.key, id);
  const add = (name = 'known') => addState(world, k.table, name, Date.now());
  const seenOf = (id) => { const { status = null, updatedAt = null } = rowOf(id); return { status, updatedAt }; };
  const decide = (id, over = {}) => call('PATCH', `${k.path}/${id}/status`, { status: k.refuse, reason: ' The shop has it back. ', reviewer: ' Anna ', seen: seenOf(id), ...over });

  it('stores status, name, reason, time, status before and proposal in one write, and closes the case', async () => {
    const id = add();
    const before = rowOf(id);
    const r = await decide(id);
    expect([r.status, r.body.data.status, r.body.data.cases]).toEqual([200, k.refuse, { state: 'closed', closed: [`CASE-${id}`], open: [] }]);
    const row = rowOf(id);
    expect(row).toEqual({ ...before, status: k.refuse, updatedAt: expect.any(String), decisions: [{ at: row.updatedAt, reviewer: 'Anna', reason: 'The shop has it back.', statusBefore: k.open, status: k.refuse, proposal: { decision: k.proposal, reasoning: before.riskAssessment.reasoning, evaluatedAt: before.riskAssessment.evaluatedAt } }] });
    expect(world.writes).toEqual([{ table: k.table, changes: 1 }, { table: 'cases', changes: 1 }]);
    const closed = world.get('cases', 'case_id', `CASE-${id}`);
    expect(closed).toMatchObject({ status: 'RESOLVED', resolution: 'DECIDED_BY_PERSON', decidedStatus: k.refuse, resolvedAt: closed.updatedAt, sellerId: null });
    expect(JSON.stringify(closed)).not.toMatch(/Anna|shop has/);   // anybody can read cases
    expect(published).toEqual([]);
  });
  it('a second decision is added, the first stays', async () => {
    const id = add();
    await decide(id); const [first] = rowOf(id).decisions;
    expect((await decide(id, { status: k.approve, reviewer: 'Ben' })).status).toBe(200);
    expect(rowOf(id).decisions).toEqual([first, expect.objectContaining({ reviewer: 'Ben', statusBefore: k.refuse, status: k.approve })]);
  });
  it('refuses when the row changed since it was opened, also when the status is the same, and stores nothing', async () => {
    const id = add();
    const seen = seenOf(id);
    expect((await decide(id, { status: k.review })).status).toBe(200);
    const stored = rowOf(id);
    const late = await decide(id, { seen });
    expect([late.status, late.body.codes]).toEqual([409, ['row_changed']]);
    expect((await decide(id, { seen: { ...seenOf(id), status: 'OTHER' } })).body.codes).toEqual(['row_changed']);
    expect(rowOf(id)).toEqual(stored);
  });
  it('of two at once exactly one counts; also when another gateway writes between read and write', async () => {
    const id = add();
    const two = await Promise.all([decide(id), decide(id, { status: k.approve, reviewer: 'Ben' })]);
    expect(two.map(r => r.status).sort()).toEqual([200, 409]);
    expect(rowOf(id).decisions).toHaveLength(1);
    const other = add('unknown');
    world.beforeWrite = (table) => { if (table === k.table) { world.beforeWrite = null; world.put(k.table, k.key, other, { ...rowOf(other), status: k.approve, updatedAt: 'later' }); } };
    const r = await decide(other);
    expect([r.status, r.body.codes, rowOf(other).status, rowOf(other).decisions]).toEqual([409, ['row_changed'], k.approve, undefined]);
  });
  it('keep in review leaves the case open, and the mark of a missing case', async () => {
    const id = add();
    expect((await decide(id, { status: k.review })).body.data.cases).toEqual({ state: 'kept', closed: [], open: [`CASE-${id}`] });
    expect(world.cases()[0].status).toBe('OPEN');
    const missing = add('casemissing');
    expect((await decide(missing, { status: k.review })).body.data).toMatchObject({ caseMissing: true, cases: { state: 'none' } });
    expect((await decide(missing)).body.data).not.toHaveProperty('caseMissing');
    expect(rowOf(missing)).not.toHaveProperty('caseMissing');
  });
  it('closes every open case of this row and no other', async () => {
    const id = add();
    addCase(world, k.table, id, { caseId: 'CASE-B', status: 'IN_REVIEW' }); addCase(world, k.table, id, { caseId: 'CASE-C', checkpoint: 'PAYOUT' }); addCase(world, k.table, 'OTHER');
    addCase(world, k.table, id, { caseId: 'CASE-D', status: 'RESOLVED', resolution: 'ESCALATED' });
    expect((await decide(id)).body.data.cases.closed).toEqual([`CASE-${id}`, 'CASE-B']);
    expect(Object.fromEntries(world.cases().map(c => [c.caseId, c.resolution ?? c.status]))).toEqual({ [`CASE-${id}`]: 'DECIDED_BY_PERSON', 'CASE-B': 'DECIDED_BY_PERSON', 'CASE-C': 'OPEN', 'CASE-OTHER': 'OPEN', 'CASE-D': 'ESCALATED' });
  });
  it('a case that cannot be closed or read is said, and the decision stands', async () => {
    const id = add();
    world.broken.set('write cases', 'fail');
    const r = await decide(id);
    expect([r.status, r.body.data.cases, rowOf(id).status]).toEqual([200, { state: 'failed', closed: [], open: [`CASE-${id}`] }, k.refuse]);
    const second = add('unknown');
    world.broken.set('read cases', 'hang'); process.env.BUYER_DB_TIMEOUT_MS = '30';
    expect((await decide(second)).body.data.cases).toEqual({ state: 'failed', closed: [], open: null });
  });
  it('more cases than are read: not said to be closed', async () => {
    const id = add();
    for (let i = 0; i < 55; i++) addCase(world, k.table, id, { caseId: `CASE-${i}` });
    expect((await decide(id)).body.data.cases.state).toBe('failed');
  });
  it('a row that cannot be written: an error, no closed case', async () => {
    const id = add();
    world.broken.set(`write ${k.table}`, 'fail');
    expect((await decide(id)).status).toBe(500);
    expect([rowOf(id).status, world.cases()[0].status]).toEqual([k.open, 'OPEN']);
  });
  it('needs a reason, a name and what was seen; nothing is stored otherwise', async () => {
    const id = add();
    const bad = [{ reason: '' }, { reason: '  ' }, { reason: undefined }, { reason: 5 }, { reason: 'x'.repeat(REASON_MAX + 1) }, { reason: 'a\u0000b' }, { reason: '\ud800' }, { reviewer: '' }, { reviewer: undefined }, { reviewer: 'x'.repeat(NAME_MAX + 1) }, { seen: undefined }, { seen: null }, { seen: { status: k.open } }, { seen: 'x' }, { status: 'EVALUATING' }, { status: 'REFUNDED' }, { status: undefined }];
    for (const over of bad) expect((await decide(id, over)).status, JSON.stringify(over)).toBe(400);
    expect(world.writes).toEqual([]);
    expect((await decide(id, { reason: `${'x'.repeat(REASON_MAX - 2)}\ny` })).status).toBe(200);
  });
  it('not while the agent works, but when it is stuck; a row without updatedAt can be decided', async () => {
    const running = add('running');
    expect((await decide(running)).body.codes).toEqual(['still_running']);
    const stuck = add('stuck');
    expect(rowOf(stuck)).not.toHaveProperty('updatedAt');
    expect((await decide(stuck)).status).toBe(200);
    expect(rowOf(stuck).decisions[0]).toMatchObject({ statusBefore: 'EVALUATING', proposal: null });
  });
  it('the older body changes the status only: no history, no case', async () => {
    const id = add();
    const before = rowOf(id);
    const r = await call('PATCH', `${k.path}/${id}/status`, { status: k.approve });
    expect([r.status, r.body.data]).toEqual([200, expect.not.objectContaining({ cases: expect.anything() })]);
    expect(rowOf(id)).toEqual({ ...before, status: k.approve, updatedAt: expect.any(String) });
    expect(world.cases()[0].status).toBe('OPEN');
  });
  it('names and reasons are given out only with the login', async () => {
    const id = add();
    const r = await decide(id);
    const open = [r.body, (await call('GET', k.path, undefined, {})).body, (await call('GET', `${k.path}/${id}`, undefined, {})).body, (await call('GET', `${k.path}/stats`, undefined, {})).body];
    for (const body of open) expect(JSON.stringify(body)).not.toMatch(/Anna|shop has|FP-SECRET/);
    for (const headers of [{}, { 'x-safety-admin-token': 'wrong' }]) {
      const refused = await call('GET', `${k.path}/${id}/review`, undefined, headers);
      expect([refused.status, refused.body.data]).toEqual([401, undefined]);
    }
    const view = await call('GET', `${k.path}/${id}/review`);
    expect(view.body.data.decisions).toEqual(rowOf(id).decisions);
    expect(view.body.data.seen).toEqual(seenOf(id));
    expect(JSON.stringify(view.body)).not.toMatch(/FP-SECRET/);
  });
  it('the state that the view gives is the one the decision needs', async () => {
    for (const name of ['known', 'stuck', 'casemissing', 'approved', 'decided']) {
      const id = add(name);
      const { seen } = (await call('GET', `${k.path}/${id}/review`)).body.data;
      expect((await decide(id, { seen })).status, name).toBe(200);
    }
    expect((await call('GET', `${k.path}/${idOfState(k.table, 'none')}/review`)).status).toBe(404);
  });
});

it('a received or refunded return is not decided here', async () => {
  for (const status of ['RECEIVED', 'REFUNDED']) {
    world.put('returns', 'return_id', 'R', { status, updatedAt: 'x' });
    const r = await call('PATCH', '/returns/R/status', { status: 'DENIED', reason: 'r', reviewer: 'n', seen: { status, updatedAt: 'x' } });
    expect([r.status, r.body.codes]).toEqual([409, ['past_decision']]);
  }
});
