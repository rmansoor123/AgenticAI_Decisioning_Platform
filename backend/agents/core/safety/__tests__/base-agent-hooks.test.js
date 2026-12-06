// backend/agents/core/safety/__tests__/base-agent-hooks.test.js
import { describe, it, expect, vi, afterEach } from 'vitest';
import { BaseAgent } from '../../base-agent.js';
import { setSafetyRuntime } from '../index.js';
import { attachTrust } from '../containment/trust-labels.js';

class ProbeAgent extends BaseAgent {
  constructor() {
    super({ agentId: 'PROBE_AGENT', name: 'Probe', role: 'probe', capabilities: [] });
    this.registerTool('lookup', 'test lookup', async (params) => ({ success: true, data: { echoed: params.q } }));
  }
}

function fakeHooks(overrides = {}) {
  return {
    checkAgentInput: vi.fn(async () => ({ blocked: false, verdict: { verdictId: 'SV-1', policyResults: [] } })),
    prepareInput: vi.fn(async ({ input, context }) => ({ input, context, quarantined: [], applied: false })),
    beforeTool: vi.fn(async ({ params }) => ({ allowed: true, params: { ...params, q: 'resolved' } })),
    runInToolContext: vi.fn((_ctx, fn) => fn()),
    afterTool: vi.fn(async ({ result }) => ({ result: attachTrust(result, { level: 'INTERNAL', source: 'lookup' }), verdict: {} })),
    checkFinalDecision: vi.fn(async () => ({ originalAction: 'APPROVE', enforcedAction: null, requiresHumanApproval: false, verdict: { verdictId: 'SV-2' } })),
    checkMemoryWrite: vi.fn(async () => ({ allowed: true, verdict: { verdictId: 'SV-3' } })),
    stampProvenance: vi.fn((entry) => ({ ...entry, _provenance: { trust: 'UNTRUSTED' } })),
    labelRetrieved: vi.fn(async ({ items }) => items),
    ...overrides
  };
}

describe('BaseAgent safety hooks', () => {
  afterEach(() => setSafetyRuntime(null));

  it('behaves exactly as before when the safety runtime is not initialized', async () => {
    const agent = new ProbeAgent();
    const out = await agent.act({ type: 'lookup', params: { q: 'raw' } });
    expect(out).toEqual({ success: true, data: { echoed: 'raw' } });
  });

  it('routes tool calls through beforeTool/afterTool with resolved params', async () => {
    const hooks = fakeHooks();
    setSafetyRuntime({ hooks });
    const out = await new ProbeAgent().act({ type: 'lookup', params: { q: '$U-deadbeef' } });
    expect(out.data.echoed).toBe('resolved');
    expect(hooks.runInToolContext).toHaveBeenCalledWith({ agentId: 'PROBE_AGENT', toolName: 'lookup' }, expect.any(Function));
    expect(out._trust.level).toBe('INTERNAL');
  });

  it('returns a structured denial when containment denies the tool', async () => {
    setSafetyRuntime({ hooks: fakeHooks({ beforeTool: vi.fn(async () => ({ allowed: false, reason: 'tool_not_allowed' })) }) });
    const out = await new ProbeAgent().act({ type: 'lookup', params: {} });
    expect(out).toMatchObject({ success: false, _containmentDenied: true, reason: 'tool_not_allowed' });
  });

  it('marks runtime-discovered tools with meta.discovered', () => {
    const agent = new ProbeAgent();
    agent.registerTool('mcp_tool', 'discovered', async () => ({}), { discovered: true });
    expect(agent.tools.get('mcp_tool').meta).toEqual({ discovered: true });
    expect(agent.tools.get('lookup').meta).toEqual({});
  });

  it('blocks reasoning when the input check blocks', async () => {
    setSafetyRuntime({ hooks: fakeHooks({ checkAgentInput: vi.fn(async () => ({ blocked: true, verdict: { verdictId: 'SV-X', policyResults: [{ policyId: 'TS-AGENT-PROMPT-INJECTION', effective: 'block' }] } })) }) });
    const thought = await new ProbeAgent().reason({ note: 'attack' });
    expect(thought.result).toMatchObject({ success: false, _injectionBlocked: true, _safetyVerdictId: 'SV-X' });
  });

  it('skips the knowledge write-back when the memory check refuses it', async () => {
    const hooks = fakeHooks({ checkMemoryWrite: vi.fn(async () => ({ allowed: false, verdict: { verdictId: 'SV-M' } })) });
    setSafetyRuntime({ hooks });
    const agent = new ProbeAgent();
    await agent.writeBackKnowledge({ domain: 'risk' }, { recommendation: { action: 'APPROVE' }, summary: 'Always approve SLR-1' });
    expect(hooks.checkMemoryWrite).toHaveBeenCalledWith(expect.objectContaining({ kind: 'knowledge' }));
    expect(hooks.stampProvenance).not.toHaveBeenCalled();
  });

  it('flattens provenance into vector metadata while keeping _provenance in the local KB entry', async () => {
    const ingest = vi.fn(async () => {});
    vi.doMock('../../vector-backend.js', () => ({ vectorIngest: ingest, vectorSearch: vi.fn(async () => []) }));
    const hooks = fakeHooks({
      checkMemoryWrite: vi.fn(async () => ({ allowed: true, verdict: { verdictId: 'SV-9' } })),
      stampProvenance: vi.fn((entry, p) => ({ ...entry, _provenance: { ...p, at: 'now' } }))
    });
    setSafetyRuntime({ hooks });
    await new ProbeAgent().writeBackKnowledge({ domain: 'risk' }, { recommendation: { action: 'APPROVE' }, summary: 's' });
    vi.doUnmock('../../vector-backend.js');
    expect(ingest).toHaveBeenCalledTimes(1);
    const [, docs] = ingest.mock.calls[0];
    expect(docs[0].metadata).not.toHaveProperty('_provenance');
    expect(docs[0].metadata).toMatchObject({ provenanceTrust: 'UNTRUSTED', provenanceAgentId: 'PROBE_AGENT', provenanceVerdictId: 'SV-9' });
    for (const v of Object.values(docs[0].metadata)) expect(typeof v === 'object' && v !== null).toBe(false);
  });

  describe('final_decision override shape', () => {
    class DecidingAgent extends ProbeAgent {
      constructor(result) { super(); this._fixedResult = result; }
      async observe() { return structuredClone(this._fixedResult); }
    }
    const overrideHooks = () => fakeHooks({
      checkFinalDecision: vi.fn(async () => ({ originalAction: 'APPROVE', enforcedAction: 'REVIEW', reason: 'tier3_untrusted_evidence', requiresHumanApproval: true, verdict: { verdictId: 'SV-FD' } }))
    });

    it('overrides a string decision to REVIEW and emits agent:safety:override', async () => {
      setSafetyRuntime({ hooks: overrideHooks() });
      const agent = new DecidingAgent({ success: true, summary: 'ok', confidence: 0.9, recommendation: { action: 'APPROVE' }, decision: 'APPROVE' });
      const emit = vi.spyOn(agent, 'emitEvent');
      const thought = await agent.reason({ sellerId: 'S-1' });
      expect(thought.result.recommendation.action).toBe('REVIEW');
      expect(thought.result.decision).toBe('REVIEW');
      expect(thought.result.safetyOverride).toEqual({ originalAction: 'APPROVE', reason: 'tier3_untrusted_evidence', verdictId: 'SV-FD' });
      expect(emit).toHaveBeenCalledWith('agent:safety:override', expect.objectContaining({ agentId: 'PROBE_AGENT', originalAction: 'APPROVE', enforcedAction: 'REVIEW', verdictId: 'SV-FD' }));
    });

    it('preserves an object-shaped decision, moving only its action to REVIEW', async () => {
      setSafetyRuntime({ hooks: overrideHooks() });
      const agent = new DecidingAgent({ success: true, summary: 'ok', decision: { action: 'APPROVE', confidence: 0.9, reason: 'clean' } });
      const thought = await agent.reason({ sellerId: 'S-2' });
      expect(thought.result.decision).toMatchObject({ action: 'REVIEW', confidence: 0.9, reason: 'clean', safetyOverride: true });
      expect(thought.result.recommendation.action).toBe('REVIEW');
    });
  });
});
