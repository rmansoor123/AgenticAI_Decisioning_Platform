// seller plan S2 Task 4: recording links through the real routes, with the statements on SQLite. What is answered, emitted, published and
// logged must be the same with and without it, also when it fails or hangs.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { KEY, sqliteDb } from '../../seller-risk/links/__tests__/helpers/sqlite-db.js';

const state = vi.hoisted(() => ({ t: null, log: [], agent: null, seen: [], hang: false, off: false }));
const other = new Map();
const isSellers = (t) => t === 'sellers';
const forever = () => new Promise(() => {});
const write = async (t, _k, id, data) => {
  const { linkAssessment: _l, honestAssessment: _h, reviewPriority: _p, ...rest } = data;
  state.log.push(['write', t, id, JSON.stringify(rest)]);
  if (isSellers(t)) state.t.put(id, data); else other.set(`${t}/${id}`, structuredClone(data));
  return { changes: 1 };
};
vi.mock('../../../shared/common/database.js', () => ({ db_ops: {
  insert: (...a) => write(...a), update: (...a) => write(...a), count: async () => 0,
  getAll: async (t) => (isSellers(t) ? state.t.sqlite.prepare('SELECT seller_id FROM sellers ORDER BY seller_id').all().map(({ seller_id: id }) => ({ data: state.t.row(id) })) : []),
  getById: async (t, k, id) => (isSellers(t) ? state.t.db.getById(t, k, id) : other.has(`${t}/${id}`) ? { data: other.get(`${t}/${id}`) } : null),
  raw: async (sql, p) => (/seller_fingerprints|AS blocked_before FROM sellers/.test(sql) ? (state.hang ? forever() : state.t.db.raw(sql, p)) : []),
  run: async (sql, p) => (/seller_fingerprints|linkAssessment/.test(sql) ? (state.hang ? forever() : state.t.db.run(sql, p)) : { changes: 0 }),
} }));
vi.mock('../../../shared/common/database-factory.js', async (original) => ({ ...(await original()), getDbBackendType: () => 'postgres' }));
vi.mock('../../../agents/index.js', () => ({ sellerOnboarding: { agentId: 'A', name: 'A', evaluateSeller: (...a) => { state.seen.push(structuredClone(a)); return state.agent(...a); }, tools: new Map() } }));
vi.mock('../seller-onboarding/id-verification.js', () => ({ verifyIdWorkflow: async () => ({}) }));
vi.mock('../seller-onboarding/test-connections.js', () => ({ createTestSellersWithConnections: async () => [] }));
vi.mock('../../../streaming/streaming-factory.js', () => ({ getStreamingBackend: async () => ({ produce: (...a) => { state.log.push(['stream', JSON.stringify(a)]); } }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: (e) => { state.log.push(['risk', JSON.stringify(e)]); } }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (...a) => { state.log.push(['publish', JSON.stringify(a)]); } }) }));
vi.mock('../../seller-risk/record.js', async (original) => { const real = await original(); return { recordHonestAssessment: (run) => real.recordHonestAssessment({ ...run, db: {
  ...run.db, run: async (_sql, [json, id]) => { state.t.put(id, { ...state.t.row(id), honestAssessment: JSON.parse(json) }); return { changes: 1 }; } } }) }; });
vi.mock('../../seller-risk/links/record.js', async (original) => { const real = await original(); return { ...real, recordLinkAssessment: (run) => (state.off ? {} : real.recordLinkAssessment({ ...run, limitMs: 60 })),
  saveAtSignUp: async (run) => { if (!state.off) await real.saveAtSignUp({ ...run, limitMs: 60 }); state.saved = true; } }; });
const { default: router } = await import('../seller-onboarding/index.js');

let server, base;
const nativeFetch = globalThis.fetch;
const send = async (method, path, body) => { const r = await nativeFetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const wait = (ms = 30) => new Promise(r => setTimeout(r, ms));
beforeAll(() => { const app = express(); app.use(express.json()); app.use(router); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(() => server.close());
beforeEach(() => {
  Object.assign(state, { t: sqliteDb(), log: [], seen: [], hang: false, off: false, agent: async () => ({ chainOfThought: [], result: { decision: { action: 'APPROVE', confidence: 0.9, reason: 'r' }, overallRisk: { score: 20 }, riskFactors: [], reasoning: 'why', evidence: [] } }) });
  vi.stubEnv('PAYMENTS_HASH_KEY', KEY); vi.stubEnv('EVAL_INTERVAL', '1000000');
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  for (const m of ['log', 'error', 'warn']) vi.spyOn(console, m).mockImplementation((...a) => { state.log.push([m, a.map(String).join(' ')]); });
});
afterEach(() => { state.t.sqlite.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const TAX = { taxId: '918273645' };
const BODY = { businessName: 'Bluebird Toys', email: 'ann@bluebird-toys.co.uk', country: 'GB', ...TAX };
const signUp = async (sellerId, body = BODY) => { const r = await send('POST', '/sellers', { ...body, sellerId }); await wait(); return r; };
const links = (id) => state.t.row(id).linkAssessment;
const block = (id) => send('PATCH', `/sellers/${id}/status`, { status: 'BLOCKED', reason: 'r' });

describe('what the seller page gets', () => {
  const page = async (id) => (await send('GET', `/sellers/${id}/honest-assessment`)).body.data;
  it('the linked sellers, with the status they have now', async () => {
    await signUp('SLR1');
    await signUp('SLR2');
    expect((await page('SLR2')).linked).toMatchObject({ state: 'none', now: null, live: true, sellers: [{ sellerId: 'SLR1', status: 'ACTIVE', blocked: false }] });
    await block('SLR1');
    const data = await page('SLR2');
    expect(data.linked).toMatchObject({ state: 'none', now: 'linked_to_blocked', sellers: [{ sellerId: 'SLR1', status: 'BLOCKED', blocked: true, blockedThen: false }] });
    expect(JSON.stringify(data)).not.toMatch(/918273645|bluebird|slk_/i);
  });
  it('when the status cannot be read the page still comes, with the stored one', async () => {
    await signUp('SLR1'); await block('SLR1'); await signUp('SLR2');
    state.t.db.raw = async () => { throw new Error('value 918273645'); };
    const data = await page('SLR2');
    expect(data).toMatchObject({ honest: { version: 'seller-honest-v2' }, linked: { state: 'linked_to_blocked', live: false, sellers: [{ status: null, blockedThen: true }] } });
    expect(JSON.stringify(data)).not.toContain('918273645');
  });
  it('a seller from before has no linked sellers in the answer', async () => {
    state.t.put('OLD', {});
    expect(await page('OLD')).not.toHaveProperty('linked');
  });
});

describe('onboarding', () => {
  it('a returning seller is found, and the honest decision v2 sends to a person; the onboarding decision stays', async () => {
    await signUp('SLR1'); await block('SLR1');
    await signUp('SLR2');
    expect(links('SLR2')).toMatchObject({ status: 'done', blocked: 'linked_to_blocked', links: [{ sellerId: 'SLR1' }] });
    expect(state.t.row('SLR2')).toMatchObject({ status: 'ACTIVE', onboardingRiskAssessment: { decision: 'APPROVE' }, honestAssessment: { version: 'seller-honest-v2', action: 'REVIEW', links: { blocked: 'linked_to_blocked', groupPartial: false } } });
    expect(state.t.row('SLR2').honestAssessment.reasons).toContain('linked_to_blocked');
    expect((await send('GET', '/sellers/SLR2/honest-assessment')).body.data.honest).toMatchObject({ version: 'seller-honest-v2', links: { blocked: 'linked_to_blocked' } });
    // the first one was assessed before and is not computed again
    expect(links('SLR1').linkCount).toBe(0);
  });
  it('a sign-up under the id of a seller who was never read keeps the details of the row it replaces, also when the run fails', async () => {
    for (const [i, agent] of [state.agent, async () => { throw new Error('llm down'); }].entries()) {
      state.agent = agent;
      state.t.put(`OLD${i}`, { ...BODY, taxId: `91827300${i}`, status: 'BLOCKED' });
      await signUp(`OLD${i}`, { businessName: 'Finch Books', taxId: `55544330${i}` });
      expect(links(`OLD${i}`).different).toMatchObject({ taxId: 2 });
      state.agent = agent;
      await signUp(`NEW${i}`, { businessName: 'Wren Shoes', taxId: `91827300${i}` });
      expect(links(`NEW${i}`)).toMatchObject({ blocked: 'linked_to_blocked', links: [{ sellerId: `OLD${i}`, current: false }] });
    }
  });
  it('also when the agent run failed', async () => {
    state.agent = async () => { throw new Error('llm down'); };
    await signUp('SLR1');
    expect(state.t.row('SLR1')).toMatchObject({ status: 'EVALUATION_FAILED', linkAssessment: { status: 'done', different: { taxId: 1 } } });
  });
  it('two sign-ups at once: at least one finds the other', async () => {
    await Promise.all(['SLR1', 'SLR2'].map(id => send('POST', '/sellers', { ...BODY, sellerId: id })));
    await wait(60);
    expect(links('SLR1').linkCount + links('SLR2').linkCount).toBeGreaterThan(0);
  });
  it('the answer of POST does not wait for the save at the start', async () => {
    state.hang = true; state.saved = false;
    expect((await send('POST', '/sellers', { ...BODY, sellerId: 'SLR1' })).status).toBe(202);
    expect(state.saved).toBe(false);
    await wait(90);
    expect(state.saved).toBe(true);
  });
  it('sign-ups that overlap know each other whichever run ends first, and one that hangs marks nobody as unread', async () => {
    const decide = state.agent;
    for (const order of [['A', 'B'], ['B', 'A']]) {
      state.t.sqlite.exec('DELETE FROM sellers; DELETE FROM seller_fingerprints');
      const ends = {};
      state.agent = (id) => new Promise(r => { ends[id] = () => r(decide()); });
      for (const id of ['A', 'B', 'STUCK']) expect((await send('POST', '/sellers', { ...BODY, taxId: id === 'STUCK' ? '555443322' : TAX.taxId, email: undefined, businessName: `Shop ${id}`, sellerId: id })).status).toBe(202);
      await wait();
      for (const id of order) { ends[id](); await wait(); }
      for (const id of order) expect([order, id, links(id)]).toMatchObject([order, id, { linkCount: 1, notCompared: 0, notComparedMore: false }]);
      expect(state.t.row('STUCK').status).toBe('EVALUATING');
    }
  });
  it('neither the mark simulated nor an assessment is taken from the request, and the agent sees none', async () => {
    await signUp('SLR1'); await block('SLR1');
    await signUp('SLR2', { ...BODY, simulated: true, linkAssessment: { blocked: 'FORGED' } });
    expect(links('SLR2')).toMatchObject({ simulated: false, blocked: 'linked_to_blocked' });
    await signUp('SLR2');
    await send('PUT', '/sellers/SLR2', { simulated: true, linkAssessment: 'FORGED' });
    expect(state.t.row('SLR2')).not.toHaveProperty('simulated');
    expect(links('SLR2').version).toBe('seller-links-v1');
    expect(JSON.stringify([state.seen, state.log])).not.toMatch(/FORGED|linkAssessment|linked_to_blocked|slk_/);
  });

  const quiet = (log) => log.filter(([, text]) => !String(text).startsWith('[LinkAssessment]') && !String(text).startsWith('[HonestAssessment]') && !String(text).startsWith('[ReviewPriority]'))
    .map(l => JSON.stringify(l).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T').replace(/ONB-\w+-\w+/g, 'ONB'));
  const play = async (setUp) => {
    state.t.sqlite.close(); state.t = sqliteDb(); state.log = []; state.seen = [];
    setUp();
    const post = await signUp('SLR1');
    const put = await send('PUT', '/sellers/SLR1', { taxId: '555443322' });
    await wait(90);
    return [post.status, put.status, put.body.success, quiet(state.log), JSON.parse(JSON.stringify(state.seen).replace(/ONB-\w+-\w+/g, 'ONB'))];
  };
  it('everything is the same without it, when it hangs, without a key and without migration 034', async () => {
    const without = await play(() => { state.off = true; });
    expect(without.slice(0, 3)).toEqual([202, 200, true]);
    expect(await play(() => { state.off = false; })).toEqual(without);
    expect(links('SLR1').status).toBe('done');
    expect(await play(() => { state.hang = true; })).toEqual(without);
    state.hang = false;
    expect(await play(() => { state.t.sqlite.close(); state.t = sqliteDb({ migrated: false }); })).toEqual(without);
    expect(links('SLR1')).toMatchObject({ status: 'unavailable', reason: 'migration_034_missing', groupPartial: true, blocked: null });
    expect(state.t.row('SLR1').honestAssessment).toMatchObject({ version: 'seller-honest-v2', links: { blocked: 'unavailable' }, notes: [{ check: 'links', reason: 'unavailable' }] });
    expect(await play(() => vi.stubEnv('PAYMENTS_HASH_KEY', ''))).toEqual(without);
    expect(links('SLR1')).toMatchObject({ status: 'off', reason: 'hash_key_missing' });
  });
});

describe('profile changes', () => {
  it('PUT records after a change of a compared detail, and only then', async () => {
    await signUp('SLR1'); await block('SLR1');
    await signUp('SLR2', { ...BODY, email: 'bob@finch-books.co.uk', businessName: 'Finch Books', taxId: '555443322' });
    const first = links('SLR2');
    expect(first.blocked).toBe(null);
    await send('PUT', '/sellers/SLR2', { businessCategory: 'BOOKS' });
    await wait();
    expect(links('SLR2')).toEqual(first);
    await send('PUT', '/sellers/SLR2', TAX);
    await wait();
    expect(links('SLR2')).toMatchObject({ blocked: 'linked_to_blocked', different: { taxId: 2 } });
    expect(links('SLR2').at > first.at).toBe(true);
    // a status by a person is no change of details
    const stored = links('SLR2');
    await send('PATCH', '/sellers/SLR2/status', { status: 'SUSPENDED', reason: 'r' });
    await wait();
    expect(links('SLR2')).toEqual(stored);
  });
});

describe('the mark simulated, which only the platform sets', () => {
  const RUN = 'SIM-LINKS-7';
  const marks = (row) => [row.simulated, row.simulationRun];
  const worlds = (id) => [...new Set(state.t.prints().filter(p => p.seller_id === id).map(p => p.simulated))];
  const FAILS = async () => { throw new Error('llm down'); };

  it('stays when a simulated seller signs up again, from the first save to the end, and it never meets a real one', async () => {
    const decide = state.agent;
    for (const [i, agent] of [decide, FAILS].entries()) {
      const [real, sim, twin] = ['REAL', 'SIM', 'TWIN'].map(n => `${n}${i}`);
      const taxId = `91827364${i}`;
      state.agent = decide;
      await signUp(real, { ...BODY, taxId }); await block(real);
      state.t.put(twin, { ...BODY, taxId, simulated: true, status: 'BLOCKED' });
      await signUp(twin, { ...BODY, taxId });
      state.t.put(sim, { ...BODY, taxId: `55544330${i}`, simulated: true, simulationRun: RUN });
      let end;
      state.agent = () => new Promise((resolve, reject) => { end = () => agent().then(resolve, reject); });
      state.seen = [];
      await signUp(sim, { ...BODY, taxId, simulated: false, simulationRun: 'FORGED' });
      expect([marks(state.t.row(sim)), worlds(sim), state.t.row(sim).status]).toEqual([[true, RUN], [1], 'EVALUATING']);
      expect(JSON.stringify(state.seen)).not.toMatch(/simulat|SIM-LINKS|FORGED/); // the input of the agent is what it was
      // a change by a person during the run
      const put = await send('PUT', `/sellers/${sim}`, { phone: '1', simulated: false, simulationRun: null });
      await wait();
      expect([marks(put.body.data), marks(state.t.row(sim)), worlds(sim)]).toEqual([[true, RUN], [true, RUN], [1]]);
      end(); await wait();
      expect(state.t.row(sim).status).toBe(agent === FAILS ? 'EVALUATION_FAILED' : 'ACTIVE');
      expect([marks(state.t.row(sim)), worlds(sim), worlds(real)]).toEqual([[true, RUN], [1], [0]]);
      expect(links(sim)).toMatchObject({ simulated: true, blocked: 'linked_to_blocked' });
      expect(links(sim).links.map(l => l.sellerId)).toContain(twin);
      expect(JSON.stringify(links(sim))).not.toContain('REAL');
      state.agent = decide;
      await signUp(`NEW${i}`, { ...BODY, taxId });
      expect(links(`NEW${i}`).links.map(l => l.sellerId)).toContain(real);
      expect(JSON.stringify(links(`NEW${i}`))).not.toMatch(/SIM|TWIN/);
    }
  });
  it('a mark that the platform sets during the run stays, too', async () => {
    const decide = state.agent;
    for (const agent of [decide, FAILS]) {
      state.t.sqlite.exec('DELETE FROM sellers');
      state.agent = async () => { state.t.put('SLR1', { ...state.t.row('SLR1'), simulated: true, simulationRun: RUN }); return agent(); };
      await signUp('SLR1');
      expect(marks(state.t.row('SLR1'))).toEqual([true, RUN]);
    }
  });
  it('is not taken from a request, for a new id and for a stored real seller', async () => {
    const forged = { simulated: true, simulationRun: RUN };
    for (const again of [false, true]) {
      await signUp('SLR1', { ...BODY, ...forged });
      expect([again, marks(state.t.row('SLR1')), worlds('SLR1'), links('SLR1').simulated]).toEqual([again, [undefined, undefined], [0], false]);
    }
    await send('PUT', '/sellers/SLR1', { ...forged, taxId: '555443322' });
    await wait();
    expect([marks(state.t.row('SLR1')), worlds('SLR1')]).toEqual([[undefined, undefined], [0]]);
  });
  it('only a stored true is a mark, and only a short plain text names a run', async () => {
    for (const [i, simulated] of ['true', 1, false, null].entries()) {
      state.t.put(`ODD${i}`, { simulated });
      await signUp(`ODD${i}`);
      expect([simulated, state.t.row(`ODD${i}`)]).toEqual([simulated, expect.not.objectContaining({ simulated: expect.anything() })]);
    }
    for (const [i, simulationRun] of [7, '', 'a b', 'x'.repeat(101), { a: 1 }, ['SIM'], 'SIM\n'].entries()) {
      state.t.put(`RUN${i}`, { simulated: true, simulationRun });
      await signUp(`RUN${i}`);
      expect([simulationRun, marks(state.t.row(`RUN${i}`))]).toEqual([simulationRun, [true, undefined]]);
    }
  });
});

describe('the answers of the other routes', () => {
  // every answer with a seller in it; times and what S1 records beside the decision (it has its own tests) are replaced by a word
  const plain = (answer) => JSON.parse(JSON.stringify(answer, (key, value) => (key === 'honestAssessment' ? 'stored' : value))
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T').replace(/ONB-\w+-\w+/g, 'ONB'));
  const answers = async () => {
    const all = {};
    const ask = async (name, method, path, body) => { all[name] = plain(await send(method, path, body)); await wait(); };
    await signUp('SLR1');
    await ask('block', 'PATCH', '/sellers/SLR1/status', { status: 'BLOCKED', reason: 'r' });
    await ask('post', 'POST', '/sellers', { ...BODY, sellerId: 'SLR2' });
    await ask('one', 'GET', '/sellers/SLR2');
    await ask('list', 'GET', '/sellers?status=ACTIVE');
    await ask('put', 'PUT', '/sellers/SLR2', { phone: '1' });
    await ask('patch', 'PATCH', '/sellers/SLR2/status', { status: 'SUSPENDED', reason: 'r' });
    await ask('kyc', 'GET', '/sellers/SLR2/kyc');
    await ask('evaluation', 'GET', '/sellers/SLR2/agent-evaluation');
    await ask('stats', 'GET', '/stats');
    await ask('unknown', 'GET', '/sellers/NOBODY');
    return all;
  };
  // what the code of 809143c answered to the same calls
  const evaluation = { agentId: 'A', agentName: 'A', evidenceGathered: 0, riskFactors: 0, chainOfThought: [] };
  const riskAssessment = { riskScore: 20, signals: [], decision: 'APPROVE', confidence: 0.9, reasoning: 'why', evaluatedAt: 'T', agentEvaluation: evaluation };
  const stored = { ...BODY, status: 'ACTIVE', onboardingRiskAssessment: riskAssessment, honestAssessment: 'stored' };
  const second = { ...stored, sellerId: 'SLR2' };
  const change = (to) => ({ status: to, updatedAt: 'T', statusHistory: [{ from: 'ACTIVE', to, reason: 'r', timestamp: 'T' }] });
  const ok = (data, more = {}) => ({ status: 200, body: { success: true, data, ...more } });
  const MAIN = {
    block: ok({ ...stored, sellerId: 'SLR1', ...change('BLOCKED') }),
    post: { status: 202, body: { success: true, correlationId: 'ONB', sellerId: 'SLR2', status: 'EVALUATING', message: 'Agent evaluation started. Watch the Agent Flow panel for real-time progress.' } },
    one: ok(second),
    list: ok([second], { pagination: { limit: 50, offset: 0, total: 0 } }),
    put: ok({ ...second, phone: '1', updatedAt: 'T' }),
    patch: ok({ ...second, phone: '1', ...change('SUSPENDED') }),
    kyc: ok({ sellerId: 'SLR2', verificationDetails: { identityCheck: 'PENDING', addressCheck: 'PENDING', bankAccountCheck: 'PENDING', sanctionsCheck: 'PASSED', pepCheck: 'PASSED' } }),
    evaluation: ok({ sellerId: 'SLR2', evaluation, riskAssessment }),
    stats: ok({ total: 2, byStatus: { BLOCKED: 1, SUSPENDED: 1 }, byRiskTier: { undefined: 2 }, byCountry: { GB: 2 },
      recentOnboardings: [['SLR1', 'BLOCKED'], ['SLR2', 'SUSPENDED']].map(([sellerId, status]) => ({ sellerId, businessName: 'Bluebird Toys', status })) }),
    unknown: { status: 404, body: { success: false, error: 'Seller not found' } },
  };

  it('are those from before the links (809143c), and the row keeps its assessment', async () => {
    const got = await answers();
    expect(got).toEqual(MAIN);
    expect(links('SLR2')).toMatchObject({ blocked: 'linked_to_blocked', links: [{ sellerId: 'SLR1' }] });
    expect((await send('GET', '/sellers/SLR2/honest-assessment')).body.data.linked.sellers).toMatchObject([{ sellerId: 'SLR1' }]);
  });
  it('carry nothing of another seller, whatever is stored', async () => {
    for (const linkAssessment of [{ links: [{ sellerId: 'OTHER' }] }, 'OTHER', ['OTHER'], null]) {
      state.t.put('SLR1', { linkAssessment, honestAssessment: { version: 'x' }, reviewPriority: { priority: 'high' } });
      for (const [method, path, body] of [['GET', '/sellers'], ['GET', '/sellers/SLR1'], ['PUT', '/sellers/SLR1', { businessCategory: 'BOOKS' }], ['PATCH', '/sellers/SLR1/status', { status: 'ACTIVE' }]]) {
        const { body: { data } } = await send(method, path, body);
        const seller = Array.isArray(data) ? data[0] : data;
        expect([method, path, seller.honestAssessment, 'linkAssessment' in seller, 'reviewPriority' in seller]).toEqual([method, path, { version: 'x' }, false, false]);
      }
      expect(links('SLR1')).toEqual(linkAssessment);
    }
  });
});
