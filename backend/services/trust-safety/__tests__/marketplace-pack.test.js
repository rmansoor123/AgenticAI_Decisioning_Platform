import { describe, it, expect } from 'vitest';
import { MARKETPLACE_DETECTORS } from '../policies/marketplace-detectors.js';
import { SCAN_DETECTORS } from '../policies/scan-detectors.js';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { normalizePolicy, validatePolicy } from '../../../agents/core/safety/policy-registry.js';
import { DETECTORS, RulesLayer } from '../../../agents/core/safety/layers/rules-layer.js';
import { SCAN_CHECKPOINTS } from '../../../agents/core/safety/constants.js';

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
      expect(def.packVersion).toBe(1);
    }
  });
  it('every rules-layer policy has a detector, and detectors do not collide with core', () => {
    for (const def of MARKETPLACE_PACK.policies.filter(p => p.layers.includes('rules'))) {
      expect(MARKETPLACE_PACK.detectors[def.rules?.detector || def.category]).toBeTypeOf('function');
    }
    for (const name of Object.keys(MARKETPLACE_PACK.detectors)) expect(DETECTORS[name]).toBeUndefined();
  });
  it('has 12 policies, all valid, shadow and packVersion 1', () => {
    expect(MARKETPLACE_PACK.policies).toHaveLength(12);
    for (const def of MARKETPLACE_PACK.policies) {
      expect(() => validatePolicy(normalizePolicy(def)), def.policyId).not.toThrow();
      expect(def.mode ?? 'shadow').toBe('shadow');
      expect(def.packVersion).toBe(1);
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
