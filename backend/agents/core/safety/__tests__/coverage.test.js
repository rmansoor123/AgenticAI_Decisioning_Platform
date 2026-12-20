import { describe, it, expect } from 'vitest';
import { FRAMEWORKS, VERIFICATION, ATLAS_IDS } from '../governance/frameworks.js';
import { CORE_CONTROLS, CORE_COVERAGE, CORE_NOTES } from '../governance/coverage-core.js';
import { buildCoverageMatrix } from '../governance/coverage-matrix.js';
import { AGENT_SAFETY_POLICIES } from '../policies/agent-safety-pack.js';

describe('framework catalogue (controller ruling E3, plan e ruling 19)', () => {
  it('has the eight frameworks, unique ids, a source and a verification state on every item', () => {
    expect(FRAMEWORKS.map(f => f.key)).toEqual(['owasp_llm_2025', 'owasp_agentic', 'mitre_atlas', 'nist_ai_rmf', 'eu_ai_act', 'iso_42001', 'mitre_attack', 'nist_sp_800_63b', 'pci_dss', 'card_network_rules']);
    for (const f of FRAMEWORKS) {
      expect(f.source.url || f.source.note).toBeTruthy();
      expect(new Set(f.items.map(i => i.id)).size).toBe(f.items.length);
      for (const i of f.items) { expect(VERIFICATION).toContain(i.verification); expect(i.title.length).toBeGreaterThan(2); }
    }
    const size = (k) => FRAMEWORKS.find(f => f.key === k).items.length;
    expect([size('owasp_llm_2025'), size('owasp_agentic'), size('iso_42001')]).toEqual([10, 17, 38]);
    expect(FRAMEWORKS.find(f => f.key === 'iso_42001').items.every(i => i.verification === 'secondary')).toBe(true);
  });

  it('identifier formats are exact; the ATLAS set is pinned (no id may be added without re-verification)', () => {
    const ids = (k) => FRAMEWORKS.find(f => f.key === k).items.map(i => i.id);
    expect(ids('owasp_llm_2025')).toEqual(Array.from({ length: 10 }, (_, i) => `LLM${String(i + 1).padStart(2, '0')}:2025`));
    expect(ids('owasp_agentic')).toEqual(Array.from({ length: 17 }, (_, i) => `T${i + 1}`));
    for (const id of ids('mitre_atlas')) expect(id).toMatch(/^AML\.(T\d{4}(\.\d{3})?|M\d{4})$/);
    expect(ids('mitre_atlas')).toEqual(ATLAS_IDS);
    expect(ATLAS_IDS).toHaveLength(49);
    for (const id of ids('nist_ai_rmf')) expect(id).toMatch(/^(GOVERN|MAP|MEASURE|MANAGE) \d\.\d{1,2}$/);
    expect(ids('eu_ai_act')).toEqual(['Art. 9', 'Art. 10', 'Art. 11', 'Art. 12', 'Art. 13', 'Art. 14', 'Art. 15', 'Art. 72', 'Art. 86']);
    for (const id of ids('iso_42001')) expect(id).toMatch(/^A\.\d{1,2}\.\d(\.\d)?$/);
  });

  it('controller rulings: ATLAS sha256 corrected, ASI T9 flagged unverified, OWASP Agentic Top 10 2026 (ASI01-ASI10) not catalogued', () => {
    const f = (k) => FRAMEWORKS.find(x => x.key === k);
    expect(f('mitre_atlas').source.sha256).toBe('e35c866d6a8758643a81c0bb78b83516d96d60eb4f0a7044379ea9e4d500d3ce');
    expect(f('owasp_agentic').items.filter(i => i.verification === 'unverified').map(i => i.id)).toEqual(['T9']);
    expect(f('owasp_agentic').items.find(i => i.id === 'T9').title).toContain('Agent Identity Compromise');
    expect(FRAMEWORKS.flatMap(x => x.items).some(i => /^ASI\d/.test(i.id))).toBe(false);
  });
});

describe('buildCoverageMatrix (ruling 20)', () => {
  const fw = [{ key: 'f', name: 'F', version: '1', source: { url: 'u' }, scope: 'all', items: [{ id: 'A', title: 'Alpha', verification: 'verified' }, { id: 'B', title: 'Beta', verification: 'verified' }, { id: 'C', title: 'Gamma', verification: 'unverified' }] }];
  it('statuses covered / partial / gap with counts; errors for unknown items, unknown subjects and unmapped subjects', () => {
    const m = buildCoverageMatrix({
      frameworks: fw, now: () => '2026-12-12T00:00:00.000Z',
      policies: [{ policyId: 'P1', name: 'One' }, { policyId: 'P2', name: 'Two' }], controls: [{ controlId: 'CTL-1', name: 'Control' }],
      mappings: [
        { subject: { kind: 'policy', id: 'P1' }, items: [['f', 'A', 'covers', 'n1'], ['f', 'B', 'partial', 'n2'], ['f', 'Z', 'covers', 'bad id']] },
        { subject: { kind: 'control', id: 'CTL-1' }, items: [['f', 'B', 'partial', 'n3']] },
        { subject: { kind: 'policy', id: 'GHOST' }, items: [['f', 'A', 'covers', 'x']] }
      ]
    });
    const items = Object.fromEntries(m.frameworks[0].items.map(i => [i.id, i]));
    expect(items.A).toMatchObject({ status: 'covered', coveredBy: [{ kind: 'policy', id: 'P1', level: 'covers', note: 'n1' }] });
    expect(items.B.status).toBe('partial');
    expect(items.B.coveredBy).toHaveLength(2);
    expect(items.C).toMatchObject({ status: 'gap', coveredBy: [], verification: 'unverified' });
    expect(m.frameworks[0].counts).toEqual({ total: 3, covered: 1, partial: 1, gap: 1 });
    expect(m.errors).toEqual(expect.arrayContaining([
      { kind: 'unknown_framework_item', framework: 'f', id: 'Z', subject: { kind: 'policy', id: 'P1' } },
      { kind: 'unknown_subject', subject: { kind: 'policy', id: 'GHOST' } },
      { kind: 'unmapped_subject', subject: { kind: 'policy', id: 'P2' } }]));
    expect(m.subjects.find(s => s.id === 'P1').items).toHaveLength(2);   // the invalid item is reported, not shown
  });

  it('the real core catalogue and mappings are consistent for the agent pack and core controls', () => {
    const m = buildCoverageMatrix({ mappings: CORE_COVERAGE, policies: AGENT_SAFETY_POLICIES, controls: CORE_CONTROLS, notes: CORE_NOTES });
    expect(m.errors.filter(e => e.kind !== 'unknown_subject')).toEqual([]);   // marketplace subjects are mapped in services/
    expect(CORE_CONTROLS.length).toBeGreaterThanOrEqual(20);
    // every policy in the real registry source is mapped (a future unmapped policy fails here)
    expect(m.subjects.filter(s => s.kind === 'policy').map(s => s.id).sort()).toEqual(AGENT_SAFETY_POLICIES.map(p => p.policyId).sort());
    for (const s of m.subjects) expect(s.items.length).toBeGreaterThan(0);
    // an unmapped future policy is reported
    const future = buildCoverageMatrix({ mappings: CORE_COVERAGE, policies: [...AGENT_SAFETY_POLICIES, { policyId: 'TS-FUTURE', name: 'f' }], controls: CORE_CONTROLS });
    expect(future.errors).toEqual(expect.arrayContaining([{ kind: 'unmapped_subject', subject: { kind: 'policy', id: 'TS-FUTURE' } }]));
  });
});

describe('P4 catalogues (plan P4 ruling 21)', () => {
  it('PCI DSS and card-network rules exist, every item unverified, no invented sub-requirement numbers', () => {
    const pci = FRAMEWORKS.find(f => f.key === 'pci_dss');
    const net = FRAMEWORKS.find(f => f.key === 'card_network_rules');
    expect(pci.items.map(i => i.id)).toEqual(['3', '6', '7', '8', '10', '12']);
    expect(net.items.map(i => i.id)).toEqual(['VISA-VAMP', 'MC-ECP', 'EMV-3DS-LIABILITY']);
    for (const i of [...pci.items, ...net.items]) expect(i.verification).toBe('unverified');
    expect(pci.items.every(i => /^\d{1,2}$/.test(i.id))).toBe(true);
  });
});
