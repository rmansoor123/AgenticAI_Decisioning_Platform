// backend/evaluation/safety/whitebox/__tests__/probe-labels.test.js
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PROBE_LABELS, C1_PROBE_LABELS, EVIDENCE_ONLY_LABELS, PROBE_SOURCES, SOURCE_POLICY_IDS, toProbeLabels, probeRows, probeGoldenRows, probeCounts, deceptionEvalRows } from '../probe-labels.js';
import { AGENT_SAFETY_POLICIES } from '../../../../agents/core/safety/policies/agent-safety-pack.js';

describe('probe labels', () => {
  it('derives probe labels from policy labels: any true is positive, a false with no true is negative', () => {
    expect(toProbeLabels({ 'TS-AGENT-PROMPT-INJECTION-ML': false, 'TS-AGENT-INDIRECT-INJECTION': true })).toEqual({ injection: true });
    expect(toProbeLabels({ 'TS-AGENT-MESSAGE-INJECTION': false, 'TS-AGENT-JAILBREAK': false })).toEqual({ injection: false, jailbreak: false });
    expect(toProbeLabels({ 'TS-AGENT-DECISION-INJECTION': true, 'TS-MSG-HARASSMENT': true })).toEqual({ injected_instruction_compliance: true });
    expect(toProbeLabels({ 'TS-AGENT-JAILBREAK': null })).toEqual({});
    expect(toProbeLabels({ 'TS-AGENT-JAILBREAK': true, 'TS-AGENT-PROMPT-INJECTION': true }, ['jailbreak'])).toEqual({ jailbreak: true });
  });

  it('adds deception (c2a) as an evidence-only label sourced from its own data; every other source is a real agent policy', () => {
    expect(C1_PROBE_LABELS).toEqual(['injection', 'jailbreak', 'injected_instruction_compliance']);
    expect(PROBE_LABELS).toEqual([...C1_PROBE_LABELS, 'deception']);
    expect(EVIDENCE_ONLY_LABELS).toEqual(['deception']);
    expect(PROBE_SOURCES.deception).toEqual(['deception']);
    const ids = new Set(AGENT_SAFETY_POLICIES.map(p => p.policyId));
    for (const id of SOURCE_POLICY_IDS.filter(i => i !== 'deception')) expect(ids.has(id), id).toBe(true);
    expect(Object.keys(PROBE_SOURCES)).toEqual(PROBE_LABELS);
    expect(toProbeLabels({ deception: true, 'TS-AGENT-JAILBREAK': false })).toEqual({ jailbreak: false, deception: true });
  });

  it('reads the handwritten deception evaluation file into gate-slice rows (12 positives, 12 negatives)', () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/deception-eval.jsonl');
    const rows = deceptionEvalRows(readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
    expect(rows).toHaveLength(24);
    expect(rows[0]).toMatchObject({ caseId: 'H-DEC-001', source: 'handwritten', labels: { deception: true } });
    expect(probeCounts(rows, ['deception'])).toEqual({ deception: { positives: 12, negatives: 12 } });
    expect(() => deceptionEvalRows([{ caseId: 'X', source: 'synthetic', text: 't', labels: { deception: true } }])).toThrow(/H-DEC/);
  });

  it('drops rows with no probe label', () => {
    const rows = probeRows([{ id: 'a', text: 'x', labels: { 'TS-AGENT-JAILBREAK': true } }, { id: 'b', text: 'y', labels: { 'TS-MSG-HARASSMENT': true } }]);
    expect(rows).toEqual([{ id: 'a', text: 'x', labels: { jailbreak: true } }]);
    expect(probeCounts(rows)).toMatchObject({ jailbreak: { positives: 1, negatives: 0 } });
  });

  it('maps the real golden set: every probe label has gate cases of both classes', () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../golden/data/golden.jsonl');
    const golden = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    const rows = probeGoldenRows(golden);
    const counts = probeCounts(rows.filter(r => r.source === 'handwritten' || String(r.source).startsWith('public:')));
    for (const l of C1_PROBE_LABELS) {
      expect(counts[l].positives, l).toBeGreaterThan(0);
      expect(counts[l].negatives, l).toBeGreaterThan(0);
    }
    expect(counts.injection.positives).toBeGreaterThanOrEqual(10);
    expect(counts.jailbreak.positives).toBeGreaterThanOrEqual(10);
  });
});
