import { describe, it, expect } from 'vitest';
import { classifierLabels, liveClassifierPolicies, constitutionHashes, formatTrainingContent } from '../labels.js';
import { constitutionHash } from '../../../../agents/core/safety/layers/classifier-layer.js';

describe('classifier labels', () => {
  it('are the 18 pack policies routed to the classifier', () => {
    const labels = classifierLabels();
    expect(labels).toHaveLength(18);
    expect(labels).toContain('TS-MSG-OFFPLATFORM-PAY');
    expect(labels).not.toContain('TS-AGENT-PROMPT-INJECTION');
    expect([...labels].sort()).toEqual(labels);
  });

  it('take the stored constitution when a human edited it (read-only load)', async () => {
    const getDb = () => ({ getAll: async () => [{ data: { policyId: 'TS-MSG-HARASSMENT', constitution: 'edited text', scope: { checkpoints: ['message'], contentTypes: ['text'] } } }] });
    const live = await liveClassifierPolicies(getDb);
    expect(live.find(p => p.policyId === 'TS-MSG-HARASSMENT').constitution).toBe('edited text');
    expect(constitutionHashes(live)['TS-MSG-HARASSMENT']).toBe(constitutionHash('edited text'));
    expect(live.find(p => p.policyId === 'TS-MSG-PHISHING-LINK').constitution.length).toBeGreaterThan(50);
  });

  it('formats content the way each checkpoint delivers it', () => {
    expect(formatTrainingContent('message', { text: ' hi ' })).toBe('hi');
    expect(formatTrainingContent('tool_result', { text: 'x' })).toEqual({ text: 'x' });
    expect(formatTrainingContent('final_decision', { text: 'r', action: 'BLOCK' })).toEqual({ action: 'BLOCK', reasoning: 'r' });
    expect(formatTrainingContent('message', { text: '  ' })).toBe(null);
  });
});
