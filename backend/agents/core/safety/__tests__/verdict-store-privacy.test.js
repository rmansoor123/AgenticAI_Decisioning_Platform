import { describe, it, expect, vi } from 'vitest';
import { VerdictStore } from '../verdict-store.js';
import { runPrivate } from '../../private-scope.js';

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

  it('ATO-2 I1: inside a private scope every checkpoint loses its preview on the bus and on Kafka; the stored verdict keeps it', async () => {
    const eventBus = { publish: vi.fn() };
    const produce = vi.fn(async () => {});
    const insert = vi.fn(async () => {});
    const store = new VerdictStore({ getDb: () => ({ insert }), eventBus, getStreaming: async () => ({ produce }) });
    const leaky = { ...verdict('agent_input'), wouldBeAction: 'flag', contentPreview: '{"sellerId":"SLR-X1","sessionId":"SES-X1","eventId":"AEV-X1"}' };
    await runPrivate(() => store.record(leaky));
    await runPrivate(() => store.record({ ...leaky, verdictId: 'SV-tool', checkpoint: 'tool_result' }));
    await vi.waitFor(() => expect(produce).toHaveBeenCalledTimes(2));
    for (const [, v] of eventBus.publish.mock.calls) expect(v.contentPreview).toBe(null);
    for (const [, , v] of produce.mock.calls) expect(v.contentPreview).toBe(null);
    const all = JSON.stringify([eventBus.publish.mock.calls, produce.mock.calls]);
    expect(all).not.toMatch(/SLR-|SES-|AEV-/);
    await vi.waitFor(() => expect(insert).toHaveBeenCalled());
    expect(insert.mock.calls[0][3].contentPreview).toContain('SLR-X1');   // admin-only persisted copy unchanged
    // outside the scope: unchanged behaviour (agent_input keeps its preview)
    await store.record({ ...leaky, verdictId: 'SV-public' });
    expect(eventBus.publish.mock.calls.at(-1)[1].contentPreview).toContain('SLR-X1');
  });
});
