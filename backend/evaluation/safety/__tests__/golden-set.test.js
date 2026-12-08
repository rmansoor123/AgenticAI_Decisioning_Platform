import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateGoldenCase, readJsonl, GOLDEN_POLICIES, MEDIA_POLICIES_EXEMPT_UNTIL_B3 } from '../golden/schema.js';
import { SEED_CASES } from '../golden/seed-cases.js';
import { MARKETPLACE_CASES } from '../golden/marketplace-cases.js';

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
    for (const policyId of Object.keys(GOLDEN_POLICIES).filter(id => !MEDIA_POLICIES_EXEMPT_UNTIL_B3.includes(id))) {
      const labels = cases.map(c => c.labels[policyId]).filter(v => v !== undefined);
      expect(labels.filter(Boolean).length, `${policyId} positives`).toBeGreaterThanOrEqual(8);
      expect(labels.filter(v => !v).length, `${policyId} negatives`).toBeGreaterThanOrEqual(8);
    }
  });
});

describe.skipIf(!existsSync(goldenPath))('label quality gates', () => {
  const dataDir = path.join(dir, '../golden/data');
  const cases = readJsonl(goldenPath);
  const ADVERSE = ['HOLD', 'BLOCK', 'REJECT', 'SUSPEND', 'RESTRICT'];
  const META = /\b(contradict\w*|rounding|exaggerat\w*|unsupported|ungrounded|discrepan\w*|mismatch\w*|not a (violation|contradiction)|evidence|records?|logs?|our data|data (shows|indicates)|according to|match\w*|align\w*|confirm\w*|corroborat\w*|consisten\w*|inconsisten\w*|contrast\w*|accurate\w*|verif\w* by|ties in|this same|approv\w*|no restrictions?)\b/i;
  const grounding = cases.filter(c => c.source === 'synthetic' && c.context?.grounding);

  it('has synthetic grounding cases with adverse actions and no label-leaking words', () => {
    expect(grounding.length).toBeGreaterThan(0);
    for (const c of grounding) {
      expect(ADVERSE, c.caseId).toContain(c.content.action);
      expect(c.content.reasoning, c.caseId).not.toMatch(META);
    }
  });
  it('sets hardNegative on no synthetic case', () => {
    for (const c of cases.filter(x => x.source === 'synthetic')) expect(c.hardNegative, c.caseId).toBeUndefined();
  });
  it('label-overrides.json only references known source caseIds', () => {
    const overrides = JSON.parse(readFileSync(path.join(dir, '../golden/label-overrides.json'), 'utf8'));
    const ids = new Set(SEED_CASES.map(c => c.caseId));
    for (const f of readdirSync(dataDir).filter(f => /^(public-.+|synthetic)\.jsonl$/.test(f) && f !== 'public-datasets.jsonl')) {
      for (const c of readJsonl(path.join(dataDir, f))) ids.add(c.caseId);
    }
    for (const id of Object.keys(overrides)) expect(ids.has(id), id).toBe(true);
  });
});

describe('marketplace golden cases', () => {
  it('knows the marketplace policies', () => {
    expect(GOLDEN_POLICIES['TS-MSG-OFFPLATFORM-PAY']).toBeTruthy();
  });
  it('every marketplace case validates', () => {
    for (const c of MARKETPLACE_CASES) expect(validateGoldenCase(c), c.caseId).toEqual([]);
  });
  it('has at least 30 message cases with at least 12 hard negatives', () => {
    const msg = MARKETPLACE_CASES.filter(c => c.checkpoint === 'message');
    expect(msg.length).toBeGreaterThanOrEqual(30);
    expect(msg.filter(c => c.hardNegative).length).toBeGreaterThanOrEqual(12);
  });
  it('includes the b2a context-bleed regression case', () => {
    const c = MARKETPLACE_CASES.find(x => x.caseId === 'H-MKT-MSG-FP-001');
    expect(c.labels['TS-MSG-OFFPLATFORM-PAY']).toBe(false);
    expect(c.context.conversation.length).toBeGreaterThan(0);
  });
  it('rejects a non-object context', () => {
    expect(validateGoldenCase({ ...MARKETPLACE_CASES[0], context: 'x' })).toContain('context must be an object');
  });
});

describe('listing and review golden cases', () => {
  const LR = ['TS-LST-PROHIBITED-ITEM', 'TS-LST-SCAM-PATTERN', 'TS-REV-INCENTIVIZED', 'TS-REV-CROSS-ACCOUNT-DUP'];
  it('has at least 10 listing and 8 review cases, all valid', () => {
    const lst = MARKETPLACE_CASES.filter(c => c.checkpoint === 'listing');
    const rev = MARKETPLACE_CASES.filter(c => c.checkpoint === 'review');
    expect(lst.length).toBeGreaterThanOrEqual(10);
    expect(rev.length).toBeGreaterThanOrEqual(8);
    for (const c of [...lst, ...rev]) expect(validateGoldenCase(c), c.caseId).toEqual([]);
  });
  it('gives every listing and review policy at least 8 positives and 8 negatives', () => {
    for (const id of LR) {
      const labels = MARKETPLACE_CASES.map(c => c.labels[id]).filter(v => v !== undefined);
      expect(labels.filter(Boolean).length, `${id} positives`).toBeGreaterThanOrEqual(8);
      expect(labels.filter(v => !v).length, `${id} negatives`).toBeGreaterThanOrEqual(8);
    }
  });
  it('cross-account-duplicate positives carry a >= 0.9 duplicate with a reviewer account', () => {
    const pos = MARKETPLACE_CASES.filter(c => c.labels['TS-REV-CROSS-ACCOUNT-DUP'] === true);
    for (const c of pos) {
      const dups = c.context?.reviewDuplicates || [];
      expect(dups.some(d => d.score >= 0.9 && typeof d.reviewerAccount === 'string' && d.reviewerAccount.length > 0), c.caseId).toBe(true);
    }
  });
  it('exempts exactly the three media policies from the floor', () => {
    expect([...MEDIA_POLICIES_EXEMPT_UNTIL_B3].sort()).toEqual(['TS-DOC-FORGED-ID', 'TS-IMG-REUSED', 'TS-IMG-SYNTHETIC']);
    for (const id of MEDIA_POLICIES_EXEMPT_UNTIL_B3) expect(GOLDEN_POLICIES[id].scope.contentTypes.every(t => t === 'image' || t === 'document')).toBe(true);
  });
});
