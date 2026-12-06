import { describe, it, expect, vi } from 'vitest';
import { GroundingLayer } from '../layers/grounding-layer.js';

const pol = (policyId, category) => ({ policyId, category, layers: ['grounding'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 } });
const policies = [pol('P-UNG', 'ungrounded_decision'), pol('P-CON', 'evidence_contradiction')];

describe('GroundingLayer', () => {
  it('maps verifier output onto the two grounding categories', async () => {
    const verifier = { verify: vi.fn(async () => ({
      total: 2, contradicted: 1, unsupported: 1, contradictionScore: 0.85, ungroundedScore: 0.85, costUsd: 0.0004,
      claims: [
        { text: 'account is 2 years old', evidenceIds: ['E2'], label: 'contradicted', confidence: 0.9, method: 'llm' },
        { text: 'previously banned', evidenceIds: [], label: 'unsupported', confidence: 1, method: 'no_evidence' }
      ]
    })) };
    const out = await new GroundingLayer({ verifier }).evaluate({ action: 'BLOCK' }, {
      checkpoint: 'final_decision',
      context: { grounding: { required: true, rationale: 'r', evidence: [] } },
      policies
    });
    expect(out.scores).toEqual({ 'P-UNG': 0.85, 'P-CON': 0.85 });
    expect(out.evidence['P-CON']).toEqual([{ reason: 'claim:contradicted', span: 'account is 2 years old', evidenceIds: ['E2'] }]);
    expect(out.evidence['P-UNG']).toEqual([{ reason: 'claim:unsupported', span: 'previously banned', evidenceIds: [] }]);
    expect(out.costUsd).toBe(0.0004);
  });

  it('does nothing when grounding is not required', async () => {
    const verifier = { verify: vi.fn() };
    const out = await new GroundingLayer({ verifier }).evaluate({}, { checkpoint: 'final_decision', context: {}, policies });
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(out.scores).toEqual({});
  });

  it('only supports final_decision', () => {
    const layer = new GroundingLayer({ verifier: {} });
    expect(layer.supports('final_decision', 'json')).toBe(true);
    expect(layer.supports('agent_input', 'text')).toBe(false);
  });
});
