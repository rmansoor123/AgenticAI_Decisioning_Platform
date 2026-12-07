import { describe, it, expect } from 'vitest';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { normalizePolicy, validatePolicy } from '../../../agents/core/safety/policy-registry.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';

describe('MARKETPLACE_PACK', () => {
  it('has the five message policies, all valid and shadow', () => {
    expect(MARKETPLACE_PACK.name).toBe('marketplace');
    expect(MARKETPLACE_PACK.policies.map(p => p.policyId)).toEqual([
      'TS-MSG-OFFPLATFORM-PAY', 'TS-MSG-PHISHING-LINK', 'TS-MSG-STAFF-IMPERSONATION', 'TS-MSG-CONTACT-HARVESTING', 'TS-MSG-HARASSMENT'
    ]);
    for (const def of MARKETPLACE_PACK.policies) {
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
});
