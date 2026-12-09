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

  it('withholds the content preview of private checkpoints from the Kafka safety.verdict topic too (minor 9)', async () => {
    const produce = vi.fn(async () => {});
    const store = new VerdictStore({ getDb: () => ({ insert: async () => {} }), getStreaming: async () => ({ produce }) });
    for (const cp of ['message', 'image', 'document', 'agent_input']) await store.record(verdict(cp));
    await vi.waitFor(() => expect(produce).toHaveBeenCalledTimes(4));
    const byId = Object.fromEntries(produce.mock.calls.map(([topic, key, value]) => [key, { topic, value }]));
    for (const cp of ['message', 'image', 'document']) {
      expect(byId[`SV-${cp}`].topic).toBe('safety.verdict');
      expect(byId[`SV-${cp}`].value.contentPreview).toBe(null);
    }
    expect(byId['SV-agent_input'].value.contentPreview).toBe('private words');
  });
});
