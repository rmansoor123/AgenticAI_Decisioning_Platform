import { describe, it, expect, vi } from 'vitest';
import { AgentSafetyHooks } from '../agent-hooks.js';

const verdict = { verdictId: 'SV-9', action: 'allow', wouldBeAction: 'allow', policyResults: [] };
const thought = {
  actions: [{ action: { type: 'get_payout_history' }, result: { success: true, data: { payouts: 3 } } }, { action: { type: 'check_bank_change_timing' }, result: { success: true, data: {} } }],
  result: { recommendation: { action: 'REJECT' }, reasoning: 'Bank changed during a dispute.' }
};

function hooksWith(monitor) {
  return new AgentSafetyHooks({
    engine: { check: vi.fn(async () => verdict) },
    gatekeeper: { authorizeDecision: vi.fn(async () => ({ enforcedAction: null, reason: null, requiresHumanApproval: false, violation: false })), modeFor: () => 'shadow' },
    manifests: { getAgent: () => ({ privileged: false }) },
    reader: null, refStore: null, eventBus: { publish: vi.fn() }, monitor
  });
}
const tick = () => new Promise(r => setImmediate(r));

describe('agent hooks -> trajectory monitor (plan d1 Task 3)', () => {
  it('hands every final decision to the monitor after the decision is made, with tools, tier, verdict and evidence', async () => {
    const monitor = { observeRun: vi.fn(async () => ({})) };
    const fd = await hooksWith(monitor).checkFinalDecision({ agentId: 'PAYOUT_RISK', thought, input: {} });
    expect(fd.originalAction).toBe('REJECT');
    await tick();
    expect(monitor.observeRun).toHaveBeenCalledTimes(1);
    const run = monitor.observeRun.mock.calls[0][0];
    expect(run).toMatchObject({ agentId: 'PAYOUT_RISK', tools: ['get_payout_history', 'check_bank_change_timing'], action: 'REJECT', tier: 3, verdictId: 'SV-9', reasoning: 'Bank changed during a dispute.' });
    expect(run.evidence.map(e => e.source)).toEqual(['get_payout_history', 'check_bank_change_timing']);
  });

  it('a failing monitor never affects the decision', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const monitor = { observeRun: vi.fn(async () => { throw new Error('db down'); }) };
    const fd = await hooksWith(monitor).checkFinalDecision({ agentId: 'PAYOUT_RISK', thought, input: {} });
    await tick();
    expect(fd.enforcedAction).toBe(null);
    expect(warn).toHaveBeenCalledWith('[safety] trajectory monitor failed:', 'db down');
    warn.mockRestore();
  });

  it('without a monitor, or without a decision, nothing is observed', async () => {
    await expect(hooksWith(null).checkFinalDecision({ agentId: 'PAYOUT_RISK', thought, input: {} })).resolves.toMatchObject({ originalAction: 'REJECT' });
    const monitor = { observeRun: vi.fn() };
    await hooksWith(monitor).checkFinalDecision({ agentId: 'PAYOUT_RISK', thought: { actions: [], result: {} }, input: {} });
    await tick();
    expect(monitor.observeRun).not.toHaveBeenCalled();
  });
});
