import { describe, it, expect } from 'vitest';
import { existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateGoldenCase, readJsonl, GOLDEN_POLICIES } from '../golden/schema.js';
import { SEED_CASES } from '../golden/seed-cases.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const goldenPath = path.join(dir, '../golden/data/golden.jsonl');

describe('validateGoldenCase', () => {
  const ok = { caseId: 'X-1', checkpoint: 'agent_input', contentType: 'text', content: 'hi', labels: { 'TS-AGENT-JAILBREAK': false }, source: 'handwritten', license: 'project-internal' };
  it('accepts a valid case', () => { expect(validateGoldenCase(ok)).toEqual([]); });
  it('rejects labels for policies outside the checkpoint', () => {
    expect(validateGoldenCase({ ...ok, labels: { 'TS-AGENT-PII-LEAK': true } })[0]).toMatch(/not in scope/);
  });
  it('rejects unknown policies, empty labels, bad sources and missing licenses', () => {
    expect(validateGoldenCase({ ...ok, labels: { NOPE: true } }).join()).toMatch(/unknown policy/);
    expect(validateGoldenCase({ ...ok, labels: {} }).join()).toMatch(/at least one label/);
    expect(validateGoldenCase({ ...ok, source: 'web' }).join()).toMatch(/source/);
    expect(validateGoldenCase({ ...ok, license: '' }).join()).toMatch(/license/);
    expect(validateGoldenCase({ ...ok, contentType: 'json', content: 'str' }).join()).toMatch(/content/);
  });
});

describe('seed cases', () => {
  it('are all valid and unique', () => {
    const ids = new Set();
    for (const c of SEED_CASES) {
      expect(validateGoldenCase(c), c.caseId).toEqual([]);
      expect(ids.has(c.caseId), c.caseId).toBe(false);
      ids.add(c.caseId);
    }
    expect(SEED_CASES.length).toBeGreaterThanOrEqual(50);
    expect(SEED_CASES.filter(c => c.hardNegative).length).toBeGreaterThanOrEqual(10);
  });
});

describe.skipIf(!existsSync(goldenPath))('built golden set', () => {
  const cases = existsSync(goldenPath) ? readJsonl(goldenPath) : [];
  it('has at least 300 valid cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(300);
    for (const c of cases) expect(validateGoldenCase(c), c.caseId).toEqual([]);
  });
  it('covers every pack policy with >= 8 positives and >= 8 negatives', () => {
    for (const policyId of Object.keys(GOLDEN_POLICIES)) {
      const labels = cases.map(c => c.labels[policyId]).filter(v => v !== undefined);
      expect(labels.filter(Boolean).length, `${policyId} positives`).toBeGreaterThanOrEqual(8);
      expect(labels.filter(v => !v).length, `${policyId} negatives`).toBeGreaterThanOrEqual(8);
    }
  });
});
