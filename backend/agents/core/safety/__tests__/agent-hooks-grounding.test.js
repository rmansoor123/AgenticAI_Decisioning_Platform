import { describe, it, expect, vi } from 'vitest';
import { AgentSafetyHooks, buildGroundingEvidence } from '../agent-hooks.js';
import { attachTrust } from '../containment/trust-labels.js';

const allow = { action: 'allow', verdictId: 'SV-1', policyResults: [], triggeredPolicyId: null, quarantined: false };
function hooksWith(privilegedIds = []) {
  const engine = { check: vi.fn(async () => allow) };
  const gatekeeper = { authorizeDecision: vi.fn(async () => ({ enforcedAction: null, reason: null, requiresHumanApproval: false })) };
  const manifests = { getAgent: (id) => ({ agentId: id, privileged: privilegedIds.includes(id) }) };
  return { engine, hooks: new AgentSafetyHooks({ engine, gatekeeper, manifests, reader: null, refStore: null }) };
}
const thought = (action) => ({
  actions: [
    { action: { type: 'check_velocity' }, result: attachTrust({ success: true, data: { txCount24h: 42 } }, { level: 'INTERNAL', source: 'test' }) },
    { action: { type: 'broken' }, result: { success: false, error: 'x' } }
  ],
  result: { decision: action, reasoning: 'Velocity is 42 per day.' }
});

describe('buildGroundingEvidence', () => {
  it('builds labeled evidence from successful tool results', () => {
    const ev = buildGroundingEvidence(thought('BLOCK'));
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ id: 'E1', source: 'check_velocity', trust: 'INTERNAL' });
    expect(ev[0].text).toContain('42');
  });
});

describe('checkFinalDecision grounding context', () => {
  it('requests grounding for tier-2/3 actions', async () => {
    const { engine, hooks } = hooksWith();
    await hooks.checkFinalDecision({ agentId: 'ANY', thought: thought('BLOCK') });
    const { context } = engine.check.mock.calls[0][0];
    expect(context.grounding).toMatchObject({ required: true, rationale: 'Velocity is 42 per day.' });
    expect(context.grounding.evidence).toHaveLength(1);
    expect(context.cacheDiscriminator).toMatch(/^[0-9a-f]{16}$/);
  });

  it('requests grounding for tier-0 approvals only in privileged agents', async () => {
    const priv = hooksWith(['SELLER_ONBOARDING']);
    await priv.hooks.checkFinalDecision({ agentId: 'SELLER_ONBOARDING', thought: thought('APPROVE') });
    expect(priv.engine.check.mock.calls[0][0].context.grounding?.required).toBe(true);
    const std = hooksWith();
    await std.hooks.checkFinalDecision({ agentId: 'ALERT_TRIAGE', thought: thought('APPROVE') });
    expect(std.engine.check.mock.calls[0][0].context).toEqual({});
  });

  it('does not request grounding for tier-1 actions', async () => {
    const { engine, hooks } = hooksWith(['X']);
    await hooks.checkFinalDecision({ agentId: 'X', thought: thought('REVIEW') });
    expect(engine.check.mock.calls[0][0].context).toEqual({});
  });
});
