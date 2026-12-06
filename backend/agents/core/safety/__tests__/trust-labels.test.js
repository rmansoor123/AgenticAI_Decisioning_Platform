// backend/agents/core/safety/__tests__/trust-labels.test.js
import { describe, it, expect } from 'vitest';
import { attachTrust, getTrust, lowestTrust, getAt, setAt, expandPath, findFreeText } from '../containment/trust-labels.js';
import { getToolManifest, hostAllowed, GLOBAL_EGRESS_ALLOWLIST } from '../containment/tool-manifests.js';

describe('trust labels', () => {
  it('attaches a non-enumerable label that does not leak into prompts', () => {
    const result = attachTrust({ success: true, data: { score: 3 } }, { level: 'INTERNAL', source: 'check_login_velocity' });
    expect(getTrust(result)).toBe('INTERNAL');
    expect(JSON.stringify(result)).not.toContain('_trust');
    expect(getTrust({})).toBe('UNTRUSTED');
    expect(getTrust(null)).toBe('UNTRUSTED');
  });

  it('takes the lowest trust level', () => {
    expect(lowestTrust('TRUSTED', 'INTERNAL')).toBe('INTERNAL');
    expect(lowestTrust(['INTERNAL', 'UNTRUSTED'])).toBe('UNTRUSTED');
    expect(lowestTrust()).toBe('UNTRUSTED');
  });
});

describe('path helpers', () => {
  const obj = { data: { targetListing: { title: 'A' }, similarListings: [{ title: 'B' }, { title: 'C' }] } };

  it('expands [] specs into concrete paths and reads/writes them', () => {
    const paths = expandPath(obj, 'data.similarListings[].title');
    expect(paths).toEqual(['data.similarListings[0].title', 'data.similarListings[1].title']);
    setAt(obj, paths[1], '$U-deadbeef');
    expect(getAt(obj, 'data.similarListings[1].title')).toBe('$U-deadbeef');
    expect(expandPath(obj, 'data.missing[].x')).toEqual([]);
  });

  it('finds narrative free text but not identifiers, honouring exclusions', () => {
    const input = {
      sellerId: 'SLR-ABC',
      email: 'a@b.com',
      description: 'Brand new sealed phone, ships today, contact me for a better deal please',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)',
      nested: [{ note: 'x'.repeat(130) }]
    };
    expect(findFreeText(input, { exclude: ['userAgent'] })).toEqual(['description', 'nested[0].note']);
  });

  it('blocks prototype pollution attacks', () => {
    expect(setAt({}, '__proto__.polluted', 1)).toBe(false);
    expect(({}).polluted).toBeUndefined();
    expect(setAt({a:{}}, 'a.__proto__.x', 1)).toBe(false);
    expect(getAt({}, 'constructor.name')).toBeUndefined();
    expect(findFreeText(JSON.parse('{"__proto__":{"t":"a b c d e f g h"}}'))).toEqual([]);
    expect(expandPath({}, '__proto__.x')).toEqual([]);
  });
});

describe('tool manifests', () => {
  it('declares privileged tools and defaults unknown tools to untrusted reads', () => {
    expect(getToolManifest('check_login_velocity')).toMatchObject({ sideEffect: 'read', outputTrust: 'INTERNAL' });
    expect(getToolManifest('search_knowledge_base').outputTrust).toBe('UNTRUSTED');
    expect(getToolManifest('assign_alert')).toMatchObject({ sideEffect: 'write', riskTier: 2 });
    expect(getToolManifest('verify_email')).toMatchObject({ sideEffect: 'external', allowUntrustedEgress: true });
    expect(getToolManifest('never_heard_of_it')).toMatchObject({ sideEffect: 'read', riskTier: 0, outputTrust: 'UNTRUSTED' });
  });

  it('matches hosts exactly or by suffix entry', () => {
    expect(hostAllowed('api.hunter.io', GLOBAL_EGRESS_ALLOWLIST)).toBe(true);
    expect(hostAllowed('my-index-abc.svc.pinecone.io', GLOBAL_EGRESS_ALLOWLIST)).toBe(true);
    expect(hostAllowed('localhost', GLOBAL_EGRESS_ALLOWLIST)).toBe(true);
    expect(hostAllowed('evil.test', GLOBAL_EGRESS_ALLOWLIST)).toBe(false);
    expect(hostAllowed('api.hunter.io.evil.test', GLOBAL_EGRESS_ALLOWLIST)).toBe(false);
  });
});
