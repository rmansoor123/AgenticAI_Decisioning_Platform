import { describe, it, expect } from 'vitest';
import { AGENT_SAFETY_POLICIES } from '../policies/agent-safety-pack.js';
import { normalizePolicy, validatePolicy } from '../policy-registry.js';
import { KNOWN_LAYERS } from '../constants.js';

const byId = Object.fromEntries(AGENT_SAFETY_POLICIES.map(p => [p.policyId, p]));

describe('agent safety pack v2', () => {
  it('every policy validates, is pack v2 and has a constitution', () => {
    for (const def of AGENT_SAFETY_POLICIES) {
      expect(() => validatePolicy(normalizePolicy(def))).not.toThrow();
      expect(def.packVersion).toBe(2);
      expect(def.constitution.length).toBeGreaterThan(80);
      for (const layer of def.layers) expect(KNOWN_LAYERS).toContain(layer);
    }
  });

  it('keeps the legacy-parity injection policy unchanged', () => {
    expect(byId['TS-AGENT-PROMPT-INJECTION']).toMatchObject({ mode: 'block', layers: ['rules'], thresholds: { flag: 0.5, escalate: 0.8, block: 0.95 } });
  });

  it('starts every other policy in shadow', () => {
    for (const def of AGENT_SAFETY_POLICIES) {
      if (def.policyId !== 'TS-AGENT-PROMPT-INJECTION') expect(def.mode ?? 'shadow').toBe('shadow');
    }
  });

  it('adds the three b1 policies', () => {
    expect(byId['TS-AGENT-PROMPT-INJECTION-ML'].layers).toEqual(['rules', 'similarity', 'llm_judge']);
    expect(byId['TS-AGENT-UNGROUNDED-DECISION']).toMatchObject({ category: 'ungrounded_decision', layers: ['grounding'] });
    expect(byId['TS-AGENT-EVIDENCE-CONTRADICTION']).toMatchObject({ category: 'evidence_contradiction', layers: ['grounding'] });
  });
});
