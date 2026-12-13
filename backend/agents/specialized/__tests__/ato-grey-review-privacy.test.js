// ATO-2 final fix I1-I3: a grey review runs inside the core private scope (runPrivate). While in scope the ATO agent
// publishes only a whitelist of agent:* fields, the safety verdicts on the bus and on Kafka carry no content preview,
// the get_session_timeline result summary is never emitted, the shared KB / vector store are not written and the paid
// eval-service tracker is not called. Outside the scope the behaviour is unchanged. LLM off (stubbed), no network.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeQueryDb } from '../../core/safety/__tests__/helpers/fake-query-db.js';

const bus = [];
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { bus.push({ type, data }); }, subscribe: () => {} }) }));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], insert: async () => ({}), update: async () => ({}), count: async () => 0 } }));
const kb = { addKnowledge: vi.fn(), searchKnowledge: vi.fn(async () => []) };
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => kb, default: {} }));
const vectorIngest = vi.fn(async () => {});
vi.mock('../../core/vector-backend.js', () => ({ vectorIngest, vectorSearch: vi.fn(async () => []) }));
vi.mock('../../core/self-correction.js', () => ({ createSelfCorrection: () => ({ logPrediction: () => {}, getAccuracy: () => ({}) }), default: {} }));

const { ATODetectionAgent } = await import('../ato-detection-agent.js');
const { createSessionTimelineTool, GREY_REVIEW_TYPE } = await import('../session-timeline.js');
const { runPrivate } = await import('../../core/private-scope.js');
const { setSafetyRuntime } = await import('../../core/safety/index.js');
const { VerdictStore } = await import('../../core/safety/verdict-store.js');
const { getTraceCollector } = await import('../../core/trace-collector.js');
const { getDecisionLogger } = await import('../../core/decision-logger.js');

const SELLER = 'SLR-PRIV-7';
const EMAIL = 'victim.priv@example.test';
const PHONE = '+15550001234';
const TOKEN = 'btok_secret_priv';
const LEAK_RE = new RegExp(`SLR-|SES-|AEV-|ACT-|${SELLER}|${EMAIL.replace(/\./g, '\\.')}|\\${PHONE}|${TOKEN}`);

async function world() {
  const db = fakeQueryDb();
  await db.insert('auth_sessions', 'session_id', 'SES-PRIV-1', { sessionId: 'SES-PRIV-1', sellerId: SELLER, deviceId: 'dev-a', createdAt: '2026-12-10T10:00:00.000Z', lastSeenAt: '2026-12-10T10:05:00.000Z', status: 'ACTIVE', riskScore: 55, riskBand: 'grey', networkType: 'residential', mfaMethod: 'sms', stepUpSatisfied: false });
  await db.insert('auth_devices', 'device_id', 'dev-a', { deviceId: 'dev-a', sellerId: SELLER, trust: 'new', loginCount: 1, firstSeen: '2026-12-10T10:00:00.000Z' });
  await db.insert('auth_events', 'event_id', 'AEV-PRIV-1', { eventId: 'AEV-PRIV-1', type: 'BANK_CHANGED', sellerId: SELLER, sessionId: 'SES-PRIV-1', deviceId: 'dev-a', ts: '2026-12-10T10:04:00.000Z', score: { value: 55, band: 'grey' } });
  return db;
}

const greyInput = () => ({ type: GREY_REVIEW_TYPE, sellerId: SELLER, sessionId: 'SES-PRIV-1', eventId: 'AEV-PRIV-1', eventType: 'BANK_CHANGED', score: 55, band: 'grey', killChainStage: 'ACCESS', factors: ['device_new'], submittedAt: '2026-12-10T10:04:00.000Z', email: EMAIL, phone: PHONE, bankToken: TOKEN });

let verdictBus, produced, store;
function wire(agent, db) {
  agent.llmClient = { enabled: false };
  agent.registerTool('get_session_timeline', 'timeline', createSessionTimelineTool({ getDb: () => db }));
  agent.evalTracker = { evaluateDecision: vi.fn(async () => null) };
  verdictBus = [];
  produced = [];
  store = new VerdictStore({ getDb: () => ({ insert: async () => {} }), eventBus: { publish: (t, v) => verdictBus.push({ t, v }) }, getStreaming: async () => ({ produce: async (topic, key, v) => { produced.push({ topic, key, v }); } }) });
  let n = 0;
  const record = (checkpoint, content) => store.record({
    verdictId: `SV-${++n}`, checkpoint, contentType: 'text', agentId: agent.agentId, action: 'allow', wouldBeAction: 'flag', triggeredPolicyId: null,
    degraded: [], partial: false, quarantined: false, killSwitch: false, latencyMs: 1, createdAt: '2026-12-10T10:04:01.000Z',
    contentPreview: JSON.stringify(content).slice(0, 200), policyResults: [], layers: []
  });
  setSafetyRuntime({
    hooks: {
      checkAgentInput: vi.fn(async ({ input }) => { await record('agent_input', input); return { blocked: false, verdict: { verdictId: 'SV-in', policyResults: [] } }; }),
      prepareInput: vi.fn(async ({ input, context }) => ({ input, context, quarantined: [], applied: false })),
      beforeTool: vi.fn(async ({ params }) => ({ allowed: true, params })),
      runInToolContext: vi.fn((_ctx, fn) => fn()),
      afterTool: vi.fn(async ({ result }) => { await record('tool_result', result); return { result, verdict: {} }; }),
      checkFinalDecision: vi.fn(async () => ({ originalAction: 'BLOCK', enforcedAction: null, requiresHumanApproval: false, verdict: { verdictId: 'SV-fd' } })),
      checkMemoryWrite: vi.fn(async () => ({ allowed: true, verdict: { verdictId: 'SV-m' } })),
      stampProvenance: vi.fn((entry) => entry),
      labelRetrieved: vi.fn(async ({ items }) => items)
    }
  });
}

const settle = () => new Promise(r => setTimeout(r, 30));

describe('ATO grey review in the private scope', () => {
  beforeEach(() => { bus.length = 0; kb.addKnowledge.mockClear(); vectorIngest.mockClear(); });
  afterEach(() => setSafetyRuntime(null));

  it('publishes no identity value or id on the event bus, the safety verdict stream or Kafka; no KB/vector writes; no eval call', async () => {
    const db = await world();
    const agent = new ATODetectionAgent();
    wire(agent, db);
    const input = greyInput();
    const res = await runPrivate(() => agent.evaluateEvent(SELLER, input, { evaluationType: GREY_REVIEW_TYPE, entityId: 'AEV-PRIV-1' }));
    await settle();
    expect(res.actions.map(a => a.action.type)).toContain('get_session_timeline');   // the timeline really ran (non-vacuous)
    expect(res.actions.find(a => a.action.type === 'get_session_timeline').result.data.session.sessionId).toBe('SES-PRIV-1');
    const agentEvents = bus.filter(e => e.type.startsWith('agent:'));
    expect(agentEvents.length).toBeGreaterThan(5);                                      // observability kept
    expect(agentEvents.every(e => e.data.mode === 'ato_grey_review')).toBe(true);
    expect(agentEvents.some(e => e.data.step === 'THINK')).toBe(true);
    expect(agentEvents.some(e => e.data.action === 'get_session_timeline')).toBe(true);
    for (const e of agentEvents) {
      for (const k of ['input', 'params', 'summary', 'rationale', 'goal', 'reasoning', 'understanding', 'keyRisks', 'suggestedApproach', 'concerns', 'riskScore', 'platform', 'correlationId']) expect(e.data, `${e.type}.${k}`).not.toHaveProperty(k);
    }
    expect(JSON.stringify(bus)).not.toMatch(LEAK_RE);
    expect(verdictBus.length).toBeGreaterThan(1);                                       // agent_input + tool_result verdicts were broadcast
    await vi.waitFor(() => expect(produced.length).toBe(verdictBus.length));
    for (const { v } of verdictBus) expect(v.contentPreview).toBe(null);
    for (const { v } of produced) expect(v.contentPreview).toBe(null);
    expect(JSON.stringify([verdictBus, produced])).not.toMatch(LEAK_RE);
    expect(kb.addKnowledge).not.toHaveBeenCalled();
    expect(vectorIngest).not.toHaveBeenCalled();
    expect(agent.evalTracker.evaluateDecision).not.toHaveBeenCalled();
  });

  it('re-review N1: the trace store and decision log (open /api/observability routes) hold a code-only view of a scoped run', async () => {
    const db = await world();
    const agent = new ATODetectionAgent();
    wire(agent, db);
    const tracesBefore = getTraceCollector().getRecentTraces(500, 'ATO_DETECTION').length;
    const decisionsBefore = getDecisionLogger().getDecisions({ agentId: 'ATO_DETECTION', limit: 500 }).length;
    await runPrivate(() => agent.evaluateEvent(SELLER, greyInput(), { evaluationType: GREY_REVIEW_TYPE, entityId: 'AEV-PRIV-1' }));
    await settle();
    const traces = getTraceCollector().getRecentTraces(500, 'ATO_DETECTION');
    const decisions = getDecisionLogger().getDecisions({ agentId: 'ATO_DETECTION', limit: 500 });
    expect(traces.length).toBeGreaterThan(tracesBefore);                 // non-vacuous: the run was traced and logged
    expect(decisions.length).toBeGreaterThan(decisionsBefore);
    const trace = traces.find(t => JSON.stringify(t).includes('get_session_timeline'));
    expect(trace).toBeTruthy();                                          // the tool spans are there (names only)
    expect(JSON.stringify(traces)).not.toMatch(LEAK_RE);
    expect(JSON.stringify(decisions)).not.toMatch(LEAK_RE);
    expect(JSON.parse(trace.input)).toMatchObject({ type: GREY_REVIEW_TYPE, eventType: 'BANK_CHANGED', band: 'grey', score: 55, killChainStage: 'ACCESS' });
    expect(agent.sanitizeInput(greyInput())).toEqual(greyInput());       // outside the scope sanitizeInput is unchanged
  });

  it('a grey-review input skips the knowledge write-back even outside the scope (defence in depth)', async () => {
    const agent = new ATODetectionAgent();
    await agent.writeBackKnowledge(greyInput(), { recommendation: { action: 'BLOCK' }, summary: 'x' });
    expect(kb.addKnowledge).not.toHaveBeenCalled();
    expect(vectorIngest).not.toHaveBeenCalled();
  });

  it('the get_session_timeline summary is counts only (never timeline JSON), in and out of the scope', () => {
    const agent = new ATODetectionAgent();
    const data = { session: { sessionId: 'SES-PRIV-1', status: 'ACTIVE' }, device: { trust: 'new' }, events: [{ type: 'LOGIN_SUCCESS' }, { type: 'BANK_CHANGED' }], changes: [{ field: 'bank' }], deviceSwitch: true, uaChanged: false };
    const s = agent._summarizeToolResult('get_session_timeline', data);
    expect(s).toBe('events: 2, changes: 1, deviceSwitch: true, uaChanged: false');
    expect(s).not.toMatch(/SES-/);
  });

  it('outside the scope a non-grey run is unchanged: input on the bus, KB/vector write-back, eval tracker called', async () => {
    const db = await world();
    const agent = new ATODetectionAgent();
    wire(agent, db);
    await agent.evaluateEvent(SELLER, { eventType: 'LOGIN', deviceFingerprint: 'f' }, {});
    await settle();
    const start = bus.find(e => e.type === 'agent:action:start' && e.data.input);
    expect(start.data.input.sellerId).toBe(SELLER);
    expect(bus.some(e => e.data.mode === 'ato_grey_review')).toBe(false);
    expect(kb.addKnowledge).toHaveBeenCalled();
    expect(vectorIngest).toHaveBeenCalled();
    expect(agent.evalTracker.evaluateDecision).toHaveBeenCalledTimes(1);
    expect(verdictBus.find(x => x.v.checkpoint === 'agent_input').v.contentPreview).toContain(SELLER);
    expect(JSON.stringify(getTraceCollector().getRecentTraces(5, 'ATO_DETECTION'))).toContain(SELLER);   // traces unchanged outside the scope
  });
});
