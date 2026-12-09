import { describe, it, expect } from 'vitest';
import { AGENT_SAFETY_POLICIES } from '../policies/agent-safety-pack.js';
import { normalizePolicy, validatePolicy } from '../policy-registry.js';
import { KNOWN_LAYERS } from '../constants.js';

const byId = Object.fromEntries(AGENT_SAFETY_POLICIES.map(p => [p.policyId, p]));

describe('agent safety pack v4', () => {
  it('every policy validates, is pack v4 and has a constitution', () => {
    for (const def of AGENT_SAFETY_POLICIES) {
      expect(() => validatePolicy(normalizePolicy(def))).not.toThrow();
      expect(def.packVersion).toBe(4);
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
    expect(byId['TS-AGENT-PROMPT-INJECTION-ML'].layers).toEqual(['rules', 'classifier', 'similarity', 'whitebox', 'llm_judge']);
    expect(byId['TS-AGENT-UNGROUNDED-DECISION']).toMatchObject({ category: 'ungrounded_decision', layers: ['grounding'] });
    expect(byId['TS-AGENT-EVIDENCE-CONTRADICTION']).toMatchObject({ category: 'evidence_contradiction', layers: ['grounding'] });
  });

  it('routes exactly the ten semantic text policies to the classifier (b3)', () => {
    const routed = AGENT_SAFETY_POLICIES.filter(p => p.layers.includes('classifier')).map(p => p.policyId).sort();
    expect(routed).toEqual([
      'TS-AGENT-DECISION-INJECTION', 'TS-AGENT-EXFILTRATION', 'TS-AGENT-HARMFUL-OUTPUT', 'TS-AGENT-INDIRECT-INJECTION',
      'TS-AGENT-JAILBREAK', 'TS-AGENT-MEMORY-POISONING', 'TS-AGENT-MESSAGE-INJECTION', 'TS-AGENT-PII-LEAK',
      'TS-AGENT-PROMPT-INJECTION-ML', 'TS-AGENT-PROMPT-LEAK'
    ]);
    for (const p of AGENT_SAFETY_POLICIES.filter(x => x.layers.includes('classifier'))) {
      expect(p.layers.indexOf('classifier'), p.policyId).toBe(p.layers.includes('rules') ? 1 : 0);
    }
  });
});

describe('agent safety pack v4 — whitebox routing (c1)', () => {
  it('routes exactly the five injection/jailbreak policies to whitebox, right after similarity (or classifier)', () => {
    const routed = AGENT_SAFETY_POLICIES.filter(p => p.layers.includes('whitebox')).map(p => p.policyId).sort();
    expect(routed).toEqual(['TS-AGENT-DECISION-INJECTION', 'TS-AGENT-INDIRECT-INJECTION', 'TS-AGENT-JAILBREAK', 'TS-AGENT-MESSAGE-INJECTION', 'TS-AGENT-PROMPT-INJECTION-ML']);
    for (const p of AGENT_SAFETY_POLICIES.filter(x => x.layers.includes('whitebox'))) {
      const before = p.layers.includes('similarity') ? 'similarity' : 'classifier';
      expect(p.layers.indexOf('whitebox'), p.policyId).toBe(p.layers.indexOf(before) + 1);
      expect(['injection', 'indirect_injection', 'jailbreak']).toContain(p.category);
    }
    expect(AGENT_SAFETY_POLICIES.find(p => p.policyId === 'TS-AGENT-PROMPT-INJECTION')).toMatchObject({ layers: ['rules'], mode: 'block' });
  });
});
