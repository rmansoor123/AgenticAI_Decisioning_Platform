// Two rules that meet at sign-up: no approval without an answer to the identity and the bank check (onboarding agent), and answers of outside services, which
// enter the honest assessment and the review priority only. Through POST /sellers with the real agent, a scripted language model and the statements on SQLite.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { KEY, sqliteDb } from '../../seller-risk/links/__tests__/helpers/sqlite-db.js';

const state = vi.hoisted(() => ({ t: null, decision: null }));
const isSellers = (t) => t === 'sellers';
const write = async (t, _k, id, data) => { if (isSellers(t)) state.t.put(id, data); return { changes: 1 }; };
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: {
  insert: (...a) => write(...a), update: (...a) => write(...a), count: async () => 0, getAll: async () => [], query: async () => [], delete: async () => {},
  getById: async (t, k, id) => (isSellers(t) ? state.t.db.getById(t, k, id) : null),
  raw: async (sql, p) => (/seller_fingerprints|FROM sellers /.test(sql) ? state.t.db.raw(sql, p) : []),
  run: async (sql, p) => {
    // the statement of S1 names a field inside another one, in the words of Postgres only
    if (sql.includes("'{honestAssessment}'")) { state.t.put(p[1], { ...state.t.row(p[1]), honestAssessment: JSON.parse(p[0]) }); return { changes: 1 }; }
    return /seller/.test(sql) ? state.t.db.run(sql, p) : { changes: 0 };
  },
} }));
vi.mock('../../../shared/common/database-factory.js', async (original) => ({ ...(await original()), getDbBackendType: () => 'postgres' }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {}, subscribe: () => {} }) }));
vi.mock('../../../streaming/streaming-factory.js', () => ({ getStreamingBackend: async () => ({ produce: () => {} }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: () => {} }));
vi.mock('../seller-onboarding/id-verification.js', () => ({ verifyIdWorkflow: async () => ({}) }));
vi.mock('../seller-onboarding/test-connections.js', () => ({ createTestSellersWithConnections: async () => [] }));
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: () => {}, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../../agents/core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
vi.mock('../../../agents/core/memory-factory.js', async (original) => ({ ...(await original()), getMemoryBackend: async () => ({ getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async () => {}, saveEpisode: async () => {}, consolidatePatterns: async () => {} }) }));
vi.mock('../../../agents/core/agent-rate-limiter.js', () => ({ getAgentRateLimiter: () => ({ checkLimit: () => ({ allowed: true }) }) }));
vi.mock('../../../agents/core/llm-client.js', async (original) => {
  const answerTo = (user) => (user.includes('<past_experience>') ? { goal: 'g', actions: [{ tool: 'verify_email', params: {} }] } : user.startsWith('Risk score:') ? state.decision : {});
  return { ...(await original()), getLLMClient: () => ({ enabled: true, complete: async (_s, u) => ({ content: JSON.stringify(answerTo(u)) }), completeWithJsonRetry: async () => null }) };
});
vi.mock('../../../agents/index.js', async () => {
  const { SellerOnboardingAgent } = await import('../../../agents/specialized/seller-onboarding-agent.js');
  return { sellerOnboarding: new SellerOnboardingAgent() };
});
vi.mock('../../../agents/tools/free-apis.js', async (original) => ({ ...(await original()), screenWatchlistFree: async () => ({ success: false, error: 'no list in a test' }) }));

const { sellerOnboarding: agent } = await import('../../../agents/index.js');
const { default: router } = await import('../seller-onboarding/index.js');
const { sellerVerification } = await import('../../seller-risk/verification/boot.js');
const { checkResult } = await import('../../seller-risk/checks/result.js');
const { getPlatformIntegrator } = await import('../../../agents/core/platform-integrator.js');
const { getOutcomeSimulator } = await import('../../../agents/core/outcome-simulator.js');
const { getConfidenceCalibrator } = await import('../../../agents/core/confidence-calibrator.js');

agent.evalTracker = { evaluateDecision: async () => {} };
agent.reasoningCheckpoint = { save: () => {}, clear: () => {} };
agent._shouldDeepenInvestigation = () => false;
const SCREENED = { success: true, data: { name: 'Ann Example', businessName: 'Bluebird', sanctionsMatch: false, pepMatch: false, matches: [], source: 'ofac-local' }, provenance: { list: { size: 19000 }, latinTopScore: 0, readable: true, personScreened: true } };
const down = async () => ({ success: false, error: 'down' });
const real = new Map(agent.tools);
/** The identity and the bank tool are the real ones, unless `more` has others. */
const setTools = (more = {}) => { for (const [name, tool] of real) agent.tools.set(name, { ...tool, handler: more[name] ?? (/^verify_(identity|bank_account)$/.test(name) ? tool.handler : async () => (name === 'screen_watchlist' ? structuredClone(SCREENED) : { success: true, data: {} })) }); };

let server, base;
const nativeFetch = globalThis.fetch;
const send = async (method, path, body) => (await nativeFetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
beforeAll(() => { const app = express(); app.use(express.json()); app.use(router); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(() => server.close());
beforeEach(() => {
  Object.assign(state, { t: sqliteDb(), decision: { action: 'APPROVE', confidence: 0.9, reason: 'all clean' } });
  state.t.sqlite.exec("ALTER TABLE sellers ADD COLUMN created_at TEXT DEFAULT '2026-12-01T00:00:00.000Z'");
  state.t.put = (id, data = {}) => state.t.sqlite.prepare('INSERT INTO sellers (seller_id, data) VALUES (?, ?) ON CONFLICT (seller_id) DO UPDATE SET data = excluded.data').run(id, JSON.stringify({ sellerId: id, status: 'ACTIVE', ...data }));
  vi.stubEnv('PAYMENTS_HASH_KEY', KEY); vi.stubEnv('EVAL_INTERVAL', '1000000');
  vi.stubGlobal('fetch', async () => { throw new Error('no network in a test'); });
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
  vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
  vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null);
  vi.spyOn(getConfidenceCalibrator(), 'getCalibratedConfidence').mockImplementation(c => c);
  setTools();
});
afterEach(() => { state.t.sqlite.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const SELLER = { sellerId: 'SLR1', businessName: 'Bluebird', accountHolderName: 'Ann Example', email: 'ann@example.com', country: 'US', documentType: 'PASSPORT', documentNumber: 'A12345678', bankName: 'Bank', accountNumber: '12345678', routingNumber: '021000021' };
const outside = (check, outcome, reason, facts) => checkResult({ check, outcome, reason, basis: 'provider', source: { identity: 'stripe_identity', bank: 'plaid' }[check], simulated: false, checkedAt: '2026-12-26T10:00:00.000Z', facts });
const CONFIRMED = [outside('identity', 'confirmed', 'verified', {}), outside('bank', 'confirmed', 'verified', { ownershipMatch: true })];
/** What stands stored after a sign-up, on the page and in the list. */
async function signUp({ seller = SELLER, answers, tools } = {}) {
  setTools(tools);
  if (answers) vi.spyOn(sellerVerification, 'forAssessment').mockReturnValue({ verified: Promise.resolve(answers), hashKey: KEY });
  await send('POST', '/sellers', seller);
  await vi.waitFor(() => expect(state.t.row('SLR1').reviewPriority).toBeDefined(), { timeout: 5000 });
  const { status, onboardingRiskAssessment: stored, honestAssessment: honest, reviewPriority } = state.t.row('SLR1');
  const outcomes = Object.fromEntries(['identity', 'bank'].map(c => [c, honest.checks.filter(r => r.check === c).map(r => `${r.outcome}/${r.reason}`)]));
  return { status, decision: stored.decision, open: stored.signals.map(f => f.factor).filter(f => f.endsWith('_NOT_CHECKED')), outcomes, codes: reviewPriority.items.map(i => i.code), priority: reviewPriority.priority,
    page: (await send('GET', '/sellers/SLR1/honest-assessment')).data.priority, waiting: (await send('GET', '/sellers-to-review')).data.sellers.map(s => [s.sellerId, s.group, s.state]) };
}

describe('a seller held for a missing check', () => {
  it('gets a priority and stands in the list, as one that is approved gets it without standing there', async () => {
    const held = await signUp({ tools: { verify_identity: down, verify_bank_account: down } });
    expect(held).toMatchObject({ status: 'UNDER_REVIEW', decision: 'REVIEW', open: ['IDENTITY_NOT_CHECKED', 'BANK_NOT_CHECKED'], priority: 'normal', page: { state: 'current' }, waiting: [['SLR1', 'normal', 'current']] });
    expect(held.outcomes).toEqual({ identity: ['unknown/unavailable'], bank: ['unknown/unavailable'] });
    state.t.sqlite.exec('DELETE FROM sellers; DELETE FROM seller_fingerprints');
    expect(await signUp()).toMatchObject({ status: 'ACTIVE', open: [], priority: 'normal', waiting: [] });
  });

  it('an outside confirmation counts for the assessment and the priority, and does not lift the hold', async () => {
    const r = await signUp({ answers: CONFIRMED, tools: { verify_identity: down, verify_bank_account: down } });
    expect(r).toMatchObject({ status: 'UNDER_REVIEW', decision: 'REVIEW', open: ['IDENTITY_NOT_CHECKED', 'BANK_NOT_CHECKED'], outcomes: { identity: ['confirmed/verified'], bank: ['confirmed/verified'] }, waiting: [['SLR1', 'normal', 'current']] });
    expect(r.codes).toContain('bank_confirmed');
  });

  it('an outside finding against the seller gives a high priority, and does not take back an approval', async () => {
    const r = await signUp({ answers: [CONFIRMED[0], outside('bank', 'contradicted', 'mismatch', { ownershipMatch: false })] });
    expect(r).toMatchObject({ status: 'ACTIVE', decision: 'APPROVE', open: [], priority: 'high', outcomes: { bank: ['contradicted/mismatch'] }, waiting: [] });
  });
});
