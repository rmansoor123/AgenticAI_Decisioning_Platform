// seller plan S1 Task 3: the onboarding routes with and without the honest assessment. Everything that is stored, sent, emitted,
// published and logged is recorded on one frozen clock and compared; only `honestAssessment` may differ, also when the step fails or hangs.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';

const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const state = vi.hoisted(() => ({ tables: new Map(), log: [], mode: 'real', agent: null, raw: null, run: null }));
const table = (t) => { if (!state.tables.has(t)) state.tables.set(t, new Map()); return state.tables.get(t); };
const put = (op) => async (t, _k, id, data) => { state.log.push([op, t, id, JSON.stringify(data)]); table(t).set(id, structuredClone(data)); };
vi.mock('../../../shared/common/database.js', () => ({ db_ops: {
  getAll: async (t) => [...table(t).values()].map(data => ({ data })), getById: async (t, _k, id) => (table(t).has(id) ? { data: structuredClone(table(t).get(id)) } : null),
  insert: (...a) => put('insert')(...a), update: (...a) => put('update')(...a), count: async (t) => table(t).size, run: (...a) => state.run(...a), raw: async (...a) => state.raw(...a),
} }));
/** The one conditional statement of record.js, as Postgres would carry it out. */
const runStatement = async (sql, [json, id, evaluatedAt]) => {
  const row = table('sellers').get(id);
  const changes = row?.onboardingRiskAssessment?.evaluatedAt === evaluatedAt ? 1 : 0;
  if (changes) row.honestAssessment = JSON.parse(json);
  state.log.push(['run', sql, id, changes]);
  return { changes };
};
vi.mock('../../../shared/common/database-factory.js', async (original) => ({ ...(await original()), getDbBackendType: () => 'postgres' }));
vi.mock('../../../agents/index.js', () => ({ sellerOnboarding: { agentId: 'SELLER_ONBOARDING', name: 'Seller Onboarding', evaluateSeller: (...a) => state.agent(...a), tools: new Map([['t', { handler: async () => ({ success: true, data: { a: 1 }, provenance: { b: 2 } }) }], ['n', { handler: async () => null }]]) } }));
vi.mock('../seller-onboarding/id-verification.js', () => ({ verifyIdWorkflow: async () => ({}) }));
vi.mock('../seller-onboarding/test-connections.js', () => ({ createTestSellersWithConnections: async () => [] }));
vi.mock('../../../streaming/streaming-factory.js', () => ({ getStreamingBackend: async () => ({ produce: (...a) => { state.log.push(['stream', JSON.stringify(a)]); } }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: (e) => { state.log.push(['risk', JSON.stringify(e)]); } }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (...a) => { state.log.push(['publish', JSON.stringify(a)]); } }) }));
vi.mock('../../seller-risk/record.js', async (original) => {
  const { recordHonestAssessment } = await original();
  return { recordHonestAssessment: (run) => {
    if (state.mode === 'off') return undefined;
    if (state.mode === 'hang') return recordHonestAssessment({ ...run, screenPerson: () => new Promise(() => {}), findDuplicates: () => new Promise(() => {}), limitMs: 20 });
    if (state.mode === 'fail') return recordHonestAssessment({ ...run, now: () => { throw new Error('x'); } });
    if (state.mode === 'dbhang') return recordHonestAssessment({ ...run, limitMs: 20, db: { run: () => new Promise(() => {}) } });
    return recordHonestAssessment(run);
  } };
});
vi.mock('../../seller-risk/links/record.js', () => ({ recordLinkAssessment: () => ({}), saveAtSignUp: async () => {} })); // see link-assessment-route.test.js
vi.mock('../../seller-risk/detection/record.js', () => ({ recordReviewPriority: async () => {} })); // see review-priority-route.test.js
const { setSafetyRuntime } = await import('../../../agents/core/safety/index.js');
const { RefStore } = await import('../../../agents/core/safety/containment/quarantined-reader.js');
const { sellerVerification } = await import('../../seller-risk/verification/boot.js');
const { checkResult } = await import('../../seller-risk/checks/result.js');
const { default: router } = await import('../seller-onboarding/index.js');

let server, base;
const nativeFetch = globalThis.fetch;
const send = async (method, path, body) => { const r = await nativeFetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const settle = async (ms = 0) => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); if (ms) await new Promise(r => setTimeout(r, ms)); };
beforeAll(() => { const app = express(); app.use(express.json()); app.use(router); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(() => server.close());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  for (const m of ['log', 'error', 'warn']) vi.spyOn(console, m).mockImplementation((...a) => { if (!String(a[0]).startsWith('[HonestAssessment]')) state.log.push([m, a.map(String).join(' ')]); });
  vi.stubGlobal('fetch', async (...a) => { state.log.push(['fetch', JSON.stringify(a)]); return {}; });
  vi.stubEnv('EVAL_INTERVAL', '1');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const BODY = { sellerId: 'SLR-T1', businessName: 'Bluebird Ltd', email: 'ann@example.com', accountHolderName: 'Ann Example', country: 'GB', businessCategory: 'TOYS', kycVerified: true };
const evidence = [{ source: 'verify_identity', success: true, data: { verified: true, source: 'pre-qualified' }, timestamp: 'x' }];
const answer = (action, extra = {}) => async () => ({ chainOfThought: [{ content: 'c' }], result: { decision: { action, confidence: 0.9, reason: 'r' }, overallRisk: { score: 20 }, riskFactors: [{ factor: 'F' }], reasoning: 'why', evidence, ...extra } });

async function play(mode, { agent, body = BODY, before = null }) {
  Object.assign(state, { mode, agent, raw: async () => [], run: runStatement });
  state.tables.clear(); state.log = []; global._evalCounter = 0;
  if (before) table('sellers').set(before.sellerId, structuredClone(before));
  const response = await send('POST', '/sellers', body);
  await settle(['hang', 'dbhang'].includes(mode) ? 80 : 20);
  const stored = structuredClone(table('sellers').get('SLR-T1'));
  const honest = stored.honestAssessment;
  delete stored.honestAssessment;
  const log = state.log.filter(([op, sql]) => !(op === 'run' && sql.includes('honestAssessment')));
  return { visible: { response, log, stored }, honest, extra: state.log.length - log.length };
}

const RUNS = {
  approve: { agent: answer('APPROVE') }, review: { agent: answer('REVIEW') }, reject: { agent: answer('REJECT') },
  'an experiment': { agent: answer('APPROVE', { _platformSignals: { experimentVariant: { experimentId: 'E', variant: 'v' } } }) },
  'a run without a result': { agent: async () => ({}) }, 'an agent error': { agent: async () => { throw new Error('llm down'); } },
  'a failed document': { agent: answer('APPROVE'), before: { sellerId: 'SLR-T1', kycVerified: false, idVerification: { isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] }, safety: { documentFailed: true } } },
};

describe('POST /sellers', () => {
  for (const [label, run] of Object.entries(RUNS)) {
    it(`does and says the same with and without the assessment: ${label}`, async () => {
      const without = await play('off', run);
      expect(without.honest).toBeUndefined();
      expect(without.visible.log.map(([op]) => op)).toEqual(expect.arrayContaining(['insert', 'stream', 'update', 'publish', 'log']));
      for (const mode of ['real', 'hang', 'fail', 'dbhang']) {
        const w = await play(mode, run);
        expect([mode, w.visible]).toEqual([mode, without.visible]);
        const written = ['real', 'hang'].includes(mode) && label !== 'an agent error';
        expect([mode, w.extra]).toEqual([mode, written ? 1 : 0]);
        if (written) expect(w.honest).toMatchObject({ version: 'seller-honest-v1', action: 'REVIEW', claims: { kycVerified: label !== 'a failed document' } });
      }
    });
  }

  it('the decision is stored and announced before the assessment starts, and does not wait for it', async () => {
    Object.assign(state, { mode: 'real', agent: answer('APPROVE'), run: runStatement, raw: async () => { state.log.push(['duplicates']); return []; } });
    state.tables.clear(); state.log = [];
    await send('POST', '/sellers', BODY);
    await settle(20);
    const ops = state.log.map(([op, t]) => (op === 'update' && t === 'sellers' ? 'decision' : op));
    expect(ops.indexOf('duplicates')).toBeGreaterThan(Math.max(ops.indexOf('decision'), ops.lastIndexOf('risk'), ops.lastIndexOf('publish')));
    expect(ops.at(-1)).toBe('run');
  });

  it('a run that failed inside is recorded as unavailable, with the register number of the form', async () => {
    const failedRun = async () => ({ error: 'llm down', actions: [{ action: { type: 'verify_email' }, result: { success: true, data: {} } }], result: { success: false, error: 'llm down' }, chainOfThought: null });
    const { honest, visible } = await play('real', { agent: failedRun });
    expect(visible.stored.onboardingRiskAssessment.decision).toBe('REVIEW'); // as before
    expect(honest.missing.map(m => m.reason)).not.toContain('not_run');
    expect(honest.checks.filter(c => c.check !== 'sanctions').every(c => c.outcome === 'unknown' && c.reason === 'unavailable')).toBe(true);
    const at = new Date(NOW).toISOString();
    const found = [{ source: 'verify_business', success: true, data: { source: 'opencorporates', verifiedAt: at }, provenance: { asAnswered: { companyNumber: '00102498', jurisdiction: 'gb', status: 'Active', inactive: false } } }];
    const run = await play('real', { agent: answer('APPROVE', { evidence: found }), body: { ...BODY, businessRegistrationNumber: '00102498' } });
    expect(run.honest.checks).toContainEqual(expect.objectContaining({ check: 'business', outcome: 'confirmed', reason: 'registered' }));
  });

  it('a status set while it worked stays, also when the write ends late', async () => {
    let release;
    const late = new Promise(r => { release = r; });
    Object.assign(state, { mode: 'real', agent: answer('APPROVE'), raw: async () => [], run: async (...a) => { await late; return runStatement(...a); } });
    state.tables.clear(); state.log = [];
    await send('POST', '/sellers', BODY);
    await settle(20);
    await send('PATCH', '/sellers/SLR-T1/status', { status: 'BLOCKED', reason: 'r' });
    release();
    await settle();
    expect(table('sellers').get('SLR-T1')).toMatchObject({ status: 'BLOCKED', honestAssessment: { version: 'seller-honest-v1' } });
  });

  it('resolves the references that the safety hooks left in the evidence', async () => {
    const refStore = new RefStore();
    const at = new Date(NOW).toISOString();
    const screened = [{ source: 'screen_watchlist', success: true, data: { businessName: refStore.put(BODY.businessName), sanctionsMatch: true, matches: [{ score: 1 }], source: 'ofac-local', screenedAt: at }, provenance: { list: { size: 19000, downloadedAt: at }, latinTopScore: 1 } }];
    setSafetyRuntime({ hooks: { refStore } });
    const { honest } = await play('real', { agent: answer('APPROVE', { evidence: screened }) });
    setSafetyRuntime(null);
    expect(honest.contradicted).toContainEqual(expect.objectContaining({ check: 'sanctions' }));
  });

  it('outside checks: nothing is asked while off; while on, a new run keeps an earlier answer and changes nothing else', async () => {
    const run = { agent: answer('APPROVE') }, forAssessment = vi.spyOn(sellerVerification, 'forAssessment');
    const off = await play('real', run);
    expect(forAssessment.mock.results.map(r => r.value)).toEqual([{}]);
    expect(off.honest).not.toHaveProperty('verification');
    const bank = checkResult({ check: 'bank', outcome: 'confirmed', reason: 'verified', basis: 'provider', source: 'plaid', simulated: false, checkedAt: new Date(NOW).toISOString(), facts: { ownershipMatch: true } });
    forAssessment.mockReturnValue({ verified: Promise.resolve([bank]), hashKey: 'ab'.repeat(32) });
    const on = await play('real', run);
    expect(on.visible).toEqual(off.visible);
    expect(on.honest.checks.filter(c => c.check === 'bank')).toEqual([bank]);
  });

  it('drops an assessment sent in the body', async () => {
    const seenByAgent = [];
    const agent = async (id, data) => { seenByAgent.push(JSON.stringify(data)); return answer('APPROVE')(); };
    const { honest, visible } = await play('off', { agent, body: { ...BODY, honestAssessment: { action: 'FORGED' } } });
    expect(honest).toBeUndefined();
    expect(JSON.stringify([visible, seenByAgent])).not.toContain('FORGED');
  });
});

describe('the other routes', () => {
  const row = { sellerId: 'SLR-T1', status: 'ACTIVE', honestAssessment: { action: 'REVIEW' } };
  beforeEach(() => { state.tables.clear(); table('sellers').set('SLR-T1', structuredClone(row)); });
  it('PUT keeps the stored assessment and drops one from the body', async () => {
    for (const honestAssessment of [{ action: 'APPROVE' }, null, 'x']) {
      const r = await send('PUT', '/sellers/SLR-T1', { businessName: 'New', honestAssessment });
      expect(r.body.data).toEqual({ ...row, businessName: 'New', updatedAt: new Date(NOW).toISOString() });
      expect(table('sellers').get('SLR-T1')).toEqual(r.body.data);
    }
    table('sellers').set('SLR-T1', { sellerId: 'SLR-T1' });
    await send('PUT', '/sellers/SLR-T1', { honestAssessment: { action: 'APPROVE' } });
    expect(table('sellers').get('SLR-T1')).not.toHaveProperty('honestAssessment');
  });
  it('PATCH status keeps it and takes no other field', async () => {
    await send('PATCH', '/sellers/SLR-T1/status', { status: 'BLOCKED', reason: 'r', honestAssessment: { action: 'APPROVE' } });
    expect(table('sellers').get('SLR-T1')).toMatchObject({ status: 'BLOCKED', honestAssessment: { action: 'REVIEW' } });
  });
  it('the tool endpoint answers without provenance', async () => {
    expect((await send('POST', '/tools/execute', { toolName: 't' })).body).toEqual({ success: true, toolName: 't', result: { success: true, data: { a: 1 } } });
    expect((await send('POST', '/tools/execute', { toolName: 'n' })).body).toEqual({ success: true, toolName: 'n', result: null });
  });
});
