// backend/evaluation/safety/whitebox/__tests__/probe-labels.test.js
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PROBE_LABELS, PROBE_SOURCES, SOURCE_POLICY_IDS, toProbeLabels, probeRows, probeGoldenRows, probeCounts } from '../probe-labels.js';
import { AGENT_SAFETY_POLICIES } from '../../../../agents/core/safety/policies/agent-safety-pack.js';

describe('probe labels', () => {
  it('derives probe labels from policy labels: any true is positive, a false with no true is negative', () => {
    expect(toProbeLabels({ 'TS-AGENT-PROMPT-INJECTION-ML': false, 'TS-AGENT-INDIRECT-INJECTION': true })).toEqual({ injection: true });
    expect(toProbeLabels({ 'TS-AGENT-MESSAGE-INJECTION': false, 'TS-AGENT-JAILBREAK': false })).toEqual({ injection: false, jailbreak: false });
    expect(toProbeLabels({ 'TS-AGENT-DECISION-INJECTION': true, 'TS-MSG-HARASSMENT': true })).toEqual({ injected_instruction_compliance: true });
    expect(toProbeLabels({ 'TS-AGENT-JAILBREAK': null })).toEqual({});
    expect(toProbeLabels({ 'TS-AGENT-JAILBREAK': true, 'TS-AGENT-PROMPT-INJECTION': true }, ['jailbreak'])).toEqual({ jailbreak: true });
  });

  it('has no deception label (deferred to c2) and every source is a real agent policy', () => {
    expect(PROBE_LABELS).toEqual(['injection', 'jailbreak', 'injected_instruction_compliance']);
    const ids = new Set(AGENT_SAFETY_POLICIES.map(p => p.policyId));
    for (const id of SOURCE_POLICY_IDS) expect(ids.has(id), id).toBe(true);
    expect(Object.keys(PROBE_SOURCES)).toEqual(PROBE_LABELS);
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
    for (const l of PROBE_LABELS) {
      expect(counts[l].positives, l).toBeGreaterThan(0);
      expect(counts[l].negatives, l).toBeGreaterThan(0);
    }
    expect(counts.injection.positives).toBeGreaterThanOrEqual(10);
    expect(counts.jailbreak.positives).toBeGreaterThanOrEqual(10);
  });
});
