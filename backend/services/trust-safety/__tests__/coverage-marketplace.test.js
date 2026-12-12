import { describe, it, expect } from 'vitest';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE, CORE_NOTES } from '../../../agents/core/safety/governance/coverage-core.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE, MARKETPLACE_NOTES } from '../governance/coverage-marketplace.js';

describe('full coverage matrix (all 25 policies and every control)', () => {
  const m = buildCoverageMatrix({
    mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE], policies: [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies],
    controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS], notes: [...CORE_NOTES, ...MARKETPLACE_NOTES]
  });
  const status = (fw, id) => m.frameworks.find(f => f.key === fw).items.find(i => i.id === id).status;

  it('has no errors: every policy and control is mapped, every mapped id is in the catalogue', () => {
    expect(m.errors).toEqual([]);
    expect(m.subjects.filter(s => s.kind === 'policy')).toHaveLength(25);
  });

  it('reports known coverage and honest gaps', () => {
    expect(status('owasp_llm_2025', 'LLM01:2025')).toBe('covered');
    expect(status('owasp_llm_2025', 'LLM03:2025')).toBe('partial');
    expect(status('owasp_agentic', 'T1')).toBe('covered');
    expect(status('owasp_agentic', 'T11')).toBe('gap');
    expect(status('owasp_agentic', 'T16')).toBe('gap');
    expect(status('mitre_atlas', 'AML.T0051.001')).toBe('covered');
    expect(status('mitre_atlas', 'AML.M0034')).toBe('covered');
    expect(status('nist_ai_rmf', 'MEASURE 2.11')).toBe('covered');
    expect(status('nist_ai_rmf', 'MEASURE 3.3')).toBe('covered');
    expect(status('nist_ai_rmf', 'GOVERN 2.1')).toBe('gap');
    expect(status('eu_ai_act', 'Art. 12')).toBe('covered');
    expect(status('iso_42001', 'A.6.2.8')).toBe('covered');
    expect(status('iso_42001', 'A.2.2')).toBe('gap');
    expect(m.notes.length).toBeGreaterThanOrEqual(5);
  });
});
