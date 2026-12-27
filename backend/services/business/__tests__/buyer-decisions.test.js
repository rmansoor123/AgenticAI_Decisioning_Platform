// Buyer risk B3b-1: the decision of a person through the real routers, on a SQLite in memory that runs the real statements.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';

const TOKEN = 'admin-token-for-tests';
const state = vi.hoisted(() => { process.env.SAFETY_ADMIN_TOKEN = 'admin-token-for-tests'; return { world: null }; });
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: new Proxy({}, { get: (_t, name) => (...a) => state.world.db[name](...a) }) }));
vi.mock('../../../shared/common/database-factory.js', async (original) => ({ ...(await original()), getDbBackendType: () => 'postgres' }));
const published = vi.hoisted(() => []);
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { published.push({ type, ...data }); }, emit: () => {}, subscribe: () => {} }) }));
const { addCase, addState, createWorld, idOfState } = await import('../../buyer-risk/review/__tests__/helpers/world.js');
const { default: buyerRouter } = await import('../buyer-trust/index.js');
const { default: returnsRouter } = await import('../returns/index.js');
const { getReturnsAbuseAgent } = await import('../../../agents/specialized/returns-abuse-agent.js');
const { getBuyerTrustAgent } = await import('../../../agents/specialized/buyer-trust-agent.js');
const { NAME_MAX, REASON_MAX } = await import('../buyer-decisions.js');

let server, base, world;
beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use('/buyer', buyerRouter); app.use('/returns', returnsRouter);
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());
beforeEach(() => { world = state.world = createWorld(); published.length = 0; vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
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
  const add = (name = 'known') => addState(world, k.table, name);
  const seenOf = (id) => { const { status = null, updatedAt = null } = rowOf(id); return { status, updatedAt }; };
  const decide = (id, over = {}) => call('PATCH', `${k.path}/${id}/status`, { status: k.refuse, reason: ' The shop has it back. ', reviewer: ' Anna ', seen: seenOf(id), ...over });

  it('stores status, name, reason, time, status before and proposal in one write, and closes the case', async () => {
    const id = add();
    const before = rowOf(id);
    const r = await decide(id);
    expect([r.status, r.body.data.status, r.body.data.cases]).toEqual([200, k.refuse, { state: 'closed', closed: [`CASE-${id}`], open: [] }]);
    const row = rowOf(id);
    expect(row).toEqual({ ...before, status: k.refuse, updatedAt: expect.any(String), statusAt: row.updatedAt, decisions: [{ at: row.updatedAt, reviewer: 'Anna', reason: 'The shop has it back.', statusBefore: k.open, status: k.refuse, proposal: { decision: k.proposal, reasoning: before.riskAssessment.reasoning, evaluatedAt: before.riskAssessment.evaluatedAt } }] });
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
  it('M1 a text needs something that can be seen, and no control or direction characters; the name no line break', async () => {
    const id = add();
    const bad = ['\u200b', '\u200b\u2060\ufeff', '\u3164', '\u2800', '\u00ad', 'a\u007fb', 'a\u0085b', 'a\u009bb', 'Anna\u202eneB', 'a\u2066b', 'a\u200fb', 'a\u0007b'];
    for (const [field, code] of [['reviewer', 'reviewer_invalid'], ['reason', 'reason_invalid']]) {
      for (const text of bad) { const r = await decide(id, { [field]: text }); expect([r.status, r.body.codes], `${field} ${JSON.stringify(text)}`).toEqual([400, [code]]); }
    }
    for (const text of ['Anna\nBen', 'Anna\tBen', 'Anna\rBen', 'Anna\u2028Ben', 'Anna\u200bBen', 'x'.repeat(NAME_MAX + 1)]) expect((await decide(id, { reviewer: text })).body.codes, JSON.stringify(text)).toEqual(['reviewer_invalid']);
    expect(world.writes).toEqual([]);
  });
  it('M1 names in every script, and a reason of several lines, are taken', async () => {
    const id = add();
    const names = ['Zoë O\u2019Neil-Šťastná', 'محمد علی\u200cپور', '李小龍', 'क्\u200dष', 'Владимир', 'שרה', 'ᠮᠣᠩᠭᠣᠯ\u180b', '葛\u{E0100}城', 'E\u0301va', 'X'];
    for (const reviewer of names) expect((await decide(id, { status: k.review, reviewer, reason: 'One line\n\ttwo 👩\u200d💻\r\n٣' })).status, reviewer).toBe(200);
    expect(rowOf(id).decisions.map(d => d.reviewer)).toEqual(names);
  });
  it('L1 two people one after the other: the case ends as the last decision says', async () => {
    for (const [first, second, end] of [[k.refuse, k.review, 'OPEN'], [k.review, k.refuse, 'RESOLVED'], [k.refuse, k.approve, 'RESOLVED']]) {
      world = state.world = createWorld();
      const id = add();
      let go; const gate = new Promise(r => { go = r; }); let held = false;
      const read = world.db.query;
      world.db.query = async (t, ...a) => { const rows = await read(t, ...a); if (t === 'cases' && !held) { held = true; await gate; } return rows; };
      const a = decide(id, { status: first });
      for (let i = 0; i < 200 && !held; i++) await new Promise(r => setTimeout(r, 5));
      const b = decide(id, { status: second, reviewer: 'Ben' });
      for (let i = 0; i < 200 && rowOf(id).decisions.length < 2; i++) await new Promise(r => setTimeout(r, 5));
      await new Promise(r => setTimeout(r, 20));
      go();
      expect([(await a).status, (await b).status]).toEqual([200, 200]);
      if (second === k.approve) expect([(await a).body.data.cases, world.cases()[0].decidedStatus]).toEqual([{ state: 'closed', closed: [`CASE-${id}`], open: [] }, k.approve]);
      expect(world.cases().map(c => c.status), `${first} then ${second}`).toEqual([end]);
    }
  });
  it('L2 keep in review opens the case again that a decision had closed, but not one that somebody closed in the case queue', async () => {
    const id = add();
    await decide(id);
    expect((await decide(id, { status: k.review })).body.data.cases).toEqual({ state: 'reopened', closed: [], open: [`CASE-${id}`] });
    const [open] = world.cases();
    expect(open.status).toBe('OPEN');
    for (const key of ['resolution', 'decidedStatus', 'resolvedAt']) expect(open).not.toHaveProperty(key);
    const other = add('unknown');
    world.put('cases', 'case_id', `CASE-${other}`, { ...world.get('cases', 'case_id', `CASE-${other}`), status: 'RESOLVED', resolution: 'FALSE_POSITIVE' });
    expect((await decide(other, { status: k.review })).body.data.cases).toEqual({ state: 'none', closed: [], open: [] });
    expect(world.get('cases', 'case_id', `CASE-${other}`).resolution).toBe('FALSE_POSITIVE');
  });
  it('L2 the case that a decision closed is opened, also when somebody closed another one later in the case queue', async () => {
    const id = add();
    await decide(id);
    addCase(world, k.table, id, { caseId: 'CASE-QUEUE', status: 'RESOLVED', resolution: 'CONFIRMED_FRAUD', resolvedAt: '2099-01-01T00:00:00.000Z' });
    expect((await decide(id, { status: k.review })).body.data.cases.open).toEqual([`CASE-${id}`]);
  });
  it('a case that is closed in the case queue at the same moment keeps that result', async () => {
    const id = add();
    const query = world.db.query;
    world.db.query = async (t, ...a) => {
      const rows = await query(t, ...a);
      if (t === 'cases') { world.db.query = query; world.put('cases', 'case_id', `CASE-${id}`, { ...rows[0].data, status: 'RESOLVED', resolution: 'FALSE_POSITIVE' }); }
      return rows;
    };
    await decide(id);
    expect(world.cases()[0]).toMatchObject({ resolution: 'FALSE_POSITIVE' });
    expect(world.cases()[0]).not.toHaveProperty('decidedStatus');
  });
  it('L3 closing many cases has one time limit; those left are named', async () => {
    const id = add();
    for (let i = 0; i < 30; i++) addCase(world, k.table, id, { caseId: `CASE-${i}` });
    world.beforeWrite = async (t) => { if (t === 'cases') await new Promise(r => setTimeout(r, 40)); };
    process.env.BUYER_DB_TIMEOUT_MS = '200';
    const start = performance.now();
    const { cases } = (await decide(id)).body.data;
    expect(performance.now() - start).toBeLessThan(600);
    expect([cases.state, cases.closed.length > 0, cases.closed.length + cases.open.length]).toEqual(['failed', true, 31]);
    await new Promise(r => setTimeout(r, 200));   // after the time no further write is begun
    expect(world.cases().filter(c => c.status === 'RESOLVED').length).toBeLessThanOrEqual(cases.closed.length + 1);
  });
  it('a case without a status counts as open', async () => {
    const id = add();
    const { status: _status, ...rest } = world.get('cases', 'case_id', `CASE-${id}`);
    world.put('cases', 'case_id', `CASE-${id}`, rest);
    expect((await decide(id)).body.data.cases.closed).toEqual([`CASE-${id}`]);
  });
  it('L4 an older PATCH that ends at the same status again is still a status without a name', async () => {
    const id = add();
    await decide(id);
    const view = async () => (await call('GET', `${k.path}/${id}/review`)).body.data.withoutDecision;
    expect(await view()).toBe(false);
    for (const status of [k.approve, k.refuse]) await call('PATCH', `${k.path}/${id}/status`, { status });
    expect([rowOf(id).status, await view()]).toEqual([k.refuse, true]);
    const fresh = add('unknown');
    await call('PATCH', `${k.path}/${fresh}/status`, { status: k.review });
    expect((await call('GET', `${k.path}/${fresh}/review`)).body.data.withoutDecision).toBe(true);
  });

  const agentOf = () => (k.table === 'returns' ? getReturnsAbuseAgent() : getBuyerTrustAgent());
  const says = (reasoning, confidence = 0.4) => ({ result: { success: true, recommendation: { action: 'REVIEW', confidence }, riskScore: 40, reasoning, riskFactors: [{ factor: `SEEN_fp.se(cret` }] } });
  async function submit(body = {}) {
    world.facts.sqlite.exec('CREATE TABLE IF NOT EXISTS sellers (seller_id TEXT PRIMARY KEY, data TEXT, created_at TEXT, updated_at TEXT)');
    world.put('sellers', 'seller_id', 'SLR-1', { sellerId: 'SLR-1' });
    const r = await call('POST', k.path, { sellerId: 'SLR-1', buyerId: 'BUY-1', orderId: 'ORD-1', ...body }, {});
    expect(r.status).toBe(202);
    return r.body.checkId ?? r.body.returnId;
  }
  const announced = async () => { for (let i = 0; i < 400 && !published.some(e => /^agent:decision/.test(e.type)); i++) await new Promise(r => setTimeout(r, 5)); return published.find(e => /^agent:decision/.test(e.type)); };
  it.each([['refuse', 'RESOLVED'], ['approve', 'RESOLVED'], ['review', 'OPEN']])('M4 a person who decides (%s) while the case of the agent is being opened leaves it %s', async (what, end) => {
    vi.spyOn(agentOf(), 'reason').mockResolvedValue(says('r'));
    let decided;
    world.beforeWrite = async (table) => {
      if (table !== 'cases') return;
      world.beforeWrite = null;
      const id = world.db && (await world.db.getAll(k.table))[0][k.key];
      decided = await decide(id, { status: k[what] });
    };
    const id = await submit();
    await announced(); await new Promise(r => setTimeout(r, 20));
    expect(decided.status).toBe(200);
    expect(world.cases().map(c => [c.entityId, c.status])).toEqual([[id, end]]);
    expect(rowOf(id).status).toBe(k[what]);
  });
  it('M4 also when the result could not be stored', async () => {
    vi.spyOn(agentOf(), 'reason').mockResolvedValue(says('r'));
    let id;
    world.beforeWrite = async (table) => {
      if (table === k.table) throw new Error('disk full');
      world.beforeWrite = null;
      id = (await world.db.getAll(k.table))[0][k.key];
      world.put(k.table, k.key, id, { ...rowOf(id), status: k.refuse, updatedAt: 'person' });
    };
    world.db.insert = ((insert) => async (t, ...a) => (t === k.table ? (world.put(t, ...a), { changes: 1 }) : insert(t, ...a)))(world.db.insert);
    await submit(); await announced(); await new Promise(r => setTimeout(r, 20));
    expect(world.cases().map(c => c.status)).toEqual(['RESOLVED']);
  });
  if (k.table === 'buyer_checks') {
    it('M6 a device that the agent repeats is in no row, case, event or answer, with its special characters', async () => {
      vi.spyOn(agentOf(), 'reason').mockResolvedValue(says('Seen FP.se(cret and fp.SE(CRET, not fpxse(cret'));
      const id = await submit({ deviceFingerprint: 'fp.se(cret' });
      const event = await announced();
      const row = rowOf(id);
      expect([row.deviceFingerprint, row.riskAssessment.reasoning]).toEqual(['fp.se(cret', 'Seen [device, not shown] and [device, not shown], not fpxse(cret']);
      for (const part of [event, world.cases(), row.riskAssessment, (await call('GET', k.path)).body, (await call('GET', `${k.path}/${id}`)).body, (await call('GET', `${k.path}/stats`)).body]) expect(JSON.stringify(part)).not.toMatch(/fp\.se\(cret/i);
    });
    it('M6 nor in the answers about a row that was stored before', async () => {
      const id = add();
      world.put(k.table, k.key, id, { ...rowOf(id), riskAssessment: { decision: 'FLAG', reasoning: 'Seen fp-secret', riskFactors: ['FP-SECRET'] } });
      for (const path of [k.path, `${k.path}/${id}`, `${k.path}/stats`, `${k.path}/${id}/review`]) expect(JSON.stringify((await call('GET', path)).body), path).not.toMatch(/fp-secret/i);
    });
    it('M6 a device that looks like another field changes nothing but the texts', async () => {
      const id = add();
      world.put(k.table, k.key, id, { ...rowOf(id), deviceFingerprint: 'FLAG', stated: { deviceFingerprint: id } });
      expect((await call('GET', `${k.path}/${id}`)).body.data).toMatchObject({ check_id: id, status: 'FLAG', riskAssessment: { decision: 'FLAG' } });
    });
    it('M6 the events about the input of the agent leave the device out', () => {
      const text = JSON.stringify(agentOf().sanitizeInput({ sellerId: 'S', buyerData: { buyerId: 'B', deviceFingerprint: 'FP-1', stated: { deviceFingerprint: 'FP-1', disputeCount: 1 } } }));
      expect(text).toBe('{"sellerId":"S","buyerData":{"buyerId":"B","stated":{"disputeCount":1}}}');
    });
  }
  it('M3 a request that the browser closed asks for nothing more', async () => {
    const id = add();
    const query = world.db.query; let asked = 0;
    world.db.query = async (t, ...a) => { if (t !== 'cases') { asked++; await new Promise(r => setTimeout(r, 60)); } return query(t, ...a); };
    const closing = new AbortController();
    const first = fetch(`${base}${k.path}/${id}/review`, { headers: { 'x-safety-admin-token': TOKEN }, signal: closing.signal }).catch(() => 'closed');
    for (let i = 0; i < 200 && !asked; i++) await new Promise(r => setTimeout(r, 5));
    const before = asked;
    closing.abort();
    expect(await first).toBe('closed');
    await new Promise(r => setTimeout(r, 400));
    expect(asked).toBe(before);
  });

  it('needs a reason, a name and what was seen; nothing is stored otherwise', async () => {
    const id = add();
    const bad = [{ reason: '' }, { reason: '  ' }, { reason: undefined }, { reason: 5 }, { reason: 'x'.repeat(REASON_MAX + 1) }, { reason: 'a\u0000b' }, { reason: '\ud800' }, { reviewer: '' }, { reviewer: undefined }, { reviewer: 'x'.repeat(NAME_MAX + 1) }, { seen: undefined }, { seen: null }, { seen: { status: k.open } }, { seen: { status: 5, updatedAt: null } }, { seen: { updatedAt: null } }, { seen: 'x' }, { status: 'EVALUATING' }, { status: 'REFUNDED' }, { status: undefined }];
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
    expect(rowOf(id)).toEqual({ ...before, status: k.approve, updatedAt: expect.any(String), statusAt: rowOf(id).updatedAt });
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
