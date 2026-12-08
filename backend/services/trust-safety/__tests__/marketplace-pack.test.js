import { describe, it, expect } from 'vitest';
import { MARKETPLACE_DETECTORS } from '../policies/marketplace-detectors.js';
import { SCAN_DETECTORS } from '../policies/scan-detectors.js';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { normalizePolicy, validatePolicy } from '../../../agents/core/safety/policy-registry.js';
import { DETECTORS, RulesLayer } from '../../../agents/core/safety/layers/rules-layer.js';
import { SCAN_CHECKPOINTS } from '../../../agents/core/safety/constants.js';
import { SafetyCascade } from '../../../agents/core/safety/safety-cascade.js';

describe('MARKETPLACE_PACK', () => {
  it('has the five message policies first, all valid and shadow', () => {
    expect(MARKETPLACE_PACK.name).toBe('marketplace');
    expect(MARKETPLACE_PACK.policies.slice(0, 5).map(p => p.policyId)).toEqual([
      'TS-MSG-OFFPLATFORM-PAY', 'TS-MSG-PHISHING-LINK', 'TS-MSG-STAFF-IMPERSONATION', 'TS-MSG-CONTACT-HARVESTING', 'TS-MSG-HARASSMENT'
    ]);
    for (const def of MARKETPLACE_PACK.policies.slice(0, 5)) {
      expect(() => validatePolicy(normalizePolicy(def))).not.toThrow();
      expect(def.mode ?? 'shadow').toBe('shadow');
      expect(def.scope.checkpoints).toEqual(['message']);
      expect(def.constitution.length).toBeGreaterThan(80);
      expect(def.packVersion).toBe(2);
    }
  });
  it('every rules-layer policy has a detector, and detectors do not collide with core', () => {
    for (const def of MARKETPLACE_PACK.policies.filter(p => p.layers.includes('rules'))) {
      expect(MARKETPLACE_PACK.detectors[def.rules?.detector || def.category]).toBeTypeOf('function');
    }
    for (const name of Object.keys(MARKETPLACE_PACK.detectors)) expect(DETECTORS[name]).toBeUndefined();
  });
  it('has 12 policies, all valid, shadow and packVersion 2', () => {
    expect(MARKETPLACE_PACK.policies).toHaveLength(12);
    for (const def of MARKETPLACE_PACK.policies) {
      expect(() => validatePolicy(normalizePolicy(def)), def.policyId).not.toThrow();
      expect(def.mode ?? 'shadow').toBe('shadow');
      expect(def.packVersion).toBe(2);
    }
  });
  it('scan policies sit on scan checkpoints and the synthetic policy caps the judge', () => {
    const scan = MARKETPLACE_PACK.policies.slice(5);
    expect(scan.map(p => p.policyId)).toEqual(['TS-LST-PROHIBITED-ITEM', 'TS-LST-SCAM-PATTERN', 'TS-IMG-SYNTHETIC', 'TS-IMG-REUSED', 'TS-DOC-FORGED-ID', 'TS-REV-INCENTIVIZED', 'TS-REV-CROSS-ACCOUNT-DUP']);
    for (const def of scan) expect(SCAN_CHECKPOINTS).toContain(def.scope.checkpoints[0]);
    const byId = Object.fromEntries(MARKETPLACE_PACK.policies.map(p => [p.policyId, p]));
    expect(byId['TS-IMG-SYNTHETIC'].judgeSoleCap).toBe(0.89);
    expect(byId['TS-DOC-FORGED-ID'].judgeSoleCap).toBe(0.89);
    expect(normalizePolicy(byId['TS-IMG-SYNTHETIC']).judgeSoleCap).toBe(0.89);
  });
  it('TS-IMG-REUSED uses image_reuse, not the message scam detector', async () => {
    const layer = new RulesLayer({ extraDetectors: MARKETPLACE_PACK.detectors });
    const policy = normalizePolicy(MARKETPLACE_PACK.policies.find(p => p.policyId === 'TS-IMG-REUSED'));
    const r = await layer.evaluate('image descriptor', { policies: [policy], context: { phashMatches: [{ imageId: 'I1', sellerId: 'S2', distance: 1 }] } });
    expect(r.scores['TS-IMG-REUSED']).toBe(0.9);
  });
  it('message and scan detectors share no keys', () => {
    for (const k of Object.keys(SCAN_DETECTORS)) expect(Object.hasOwn(MARKETPLACE_DETECTORS, k), k).toBe(false);
  });
});

describe('TS-DOC-FORGED-ID judge corroboration (concern 5)', () => {
  // Same stub pattern as scan-checkpoints.test.js (judgeSoleCap).
  const breakerFor = () => ({ canExecute: () => true, recordSuccess: () => {}, recordFailure: () => {} });
  const judge = (score) => ({
    name: 'llm_judge', expensive: true, supports: () => true,
    evaluate: async () => ({ scores: { 'TS-DOC-FORGED-ID': score }, certain: {}, evidence: {}, latencyMs: 1, costUsd: 0 })
  });
  const expiredOnly = { document: { mrz: { status: 'parsed', valid: true, repaired: false, checks: {}, mismatches: [], expired: true } } };
  it('an expired-only document scores 0.45 in the rules layer and cannot corroborate a 0.95 judge (capped ≤ 0.89)', async () => {
    const policy = normalizePolicy(MARKETPLACE_PACK.policies.find(p => p.policyId === 'TS-DOC-FORGED-ID'));
    const rules = new RulesLayer({ extraDetectors: MARKETPLACE_PACK.detectors });
    const cascade = new SafetyCascade({ layers: [rules, judge(0.95)], breakerFor });
    const out = await cascade.run({ checkpoint: 'document', contentType: 'document', content: 'document sha256=x', context: expiredOnly, policies: [policy], budgetMs: 5000, deferExpensive: false, forceAllLayers: true });
    const r = out.perPolicy['TS-DOC-FORGED-ID'];
    expect(r.layerScores.rules).toBe(0.45);
    expect(r.score).toBeLessThanOrEqual(0.89);
    expect(r.evidence).toContainEqual({ layer: 'llm_judge', reason: 'judge_sole_cap', cap: 0.89 });
  });
  it('routes the eight marketplace text policies to the classifier (b3)', () => {
    const routed = MARKETPLACE_PACK.policies.filter(p => p.layers.includes('classifier')).map(p => p.policyId).sort();
    expect(routed).toEqual(['TS-LST-PROHIBITED-ITEM', 'TS-LST-SCAM-PATTERN', 'TS-MSG-CONTACT-HARVESTING', 'TS-MSG-HARASSMENT',
      'TS-MSG-OFFPLATFORM-PAY', 'TS-MSG-PHISHING-LINK', 'TS-MSG-STAFF-IMPERSONATION', 'TS-REV-INCENTIVIZED']);
    for (const p of MARKETPLACE_PACK.policies) {
      if (p.scope.contentTypes.some(t => t === 'image' || t === 'document')) expect(p.layers, p.policyId).not.toContain('classifier');
    }
  });
});
