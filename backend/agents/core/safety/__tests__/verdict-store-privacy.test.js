import { describe, it, expect, vi } from 'vitest';
import { VerdictStore } from '../verdict-store.js';

const verdict = (checkpoint) => ({
  verdictId: `SV-${checkpoint}`, checkpoint, contentType: 'text', agentId: null, action: 'allow', wouldBeAction: 'allow',
  triggeredPolicyId: null, degraded: [], partial: false, quarantined: false, killSwitch: false, latencyMs: 1,
  createdAt: '2026-12-06T10:00:00Z', contentPreview: 'private words', policyResults: [], layers: []
});

describe('VerdictStore broadcast privacy (A6)', () => {
  it('withholds the content preview of message-checkpoint verdicts from the event stream', async () => {
    const eventBus = { publish: vi.fn() };
    const store = new VerdictStore({ getDb: () => ({ insert: async () => {} }), eventBus });
    await store.record(verdict('message'));
    await store.record(verdict('agent_input'));
    const [[, msg], [, agent]] = eventBus.publish.mock.calls;
    expect(msg).toMatchObject({ verdictId: 'SV-message', contentPreview: null });
    expect(agent).toMatchObject({ verdictId: 'SV-agent_input', contentPreview: 'private words' });
  });
});
