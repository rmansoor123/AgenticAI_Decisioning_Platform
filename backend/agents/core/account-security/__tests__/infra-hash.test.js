// Plan ATO-4 ruling 13: infrastructure values are keyed HMACs (never plain hashes: IPs and short tokens are enumerable).
import { describe, it, expect } from 'vitest';
import { createHash, createHmac } from 'crypto';
import { createInfraHasher, INFRA_KINDS, INFRA_KEY_RE } from '../infra-hash.js';

const SECRET = 'k'.repeat(32);
describe('createInfraHasher', () => {
  it('kind-prefixed 24-hex keys; deterministic per secret; differs across kinds and secrets', () => {
    const h = createInfraHasher(SECRET);
    const k = h.key('ip', '203.0.113.9');
    expect(k).toMatch(INFRA_KEY_RE);
    expect(k.startsWith('ip:')).toBe(true);
    expect(h.key('ip', '203.0.113.9')).toBe(k);
    expect(h.key('device', '203.0.113.9')).not.toBe(k.replace('ip:', 'device:'));
    expect(createInfraHasher('z'.repeat(32)).key('ip', '203.0.113.9')).not.toBe(k);
    expect(k.slice(3)).not.toBe(createHash('sha256').update('ip:203.0.113.9').digest('hex').slice(0, 24));   // not a plain hash
    expect(INFRA_KINDS).toEqual(['ip', 'asn', 'device', 'bank', 'account']);
  });
  it('refuses short secrets and unknown kinds; empty values give null', () => {
    expect(() => createInfraHasher('short')).toThrow(/infra_secret_short/);
    expect(() => createInfraHasher(SECRET).key('email', 'x')).toThrow(/infra_kind_unknown/);
    expect(createInfraHasher(SECRET).key('bank', null)).toBeNull();
    expect(createInfraHasher(SECRET).key('bank', '')).toBeNull();
  });
  it('exposes a non-reversible key id (first 8 hex of HMAC(secret, "key-id")); never the secret; differs per secret', () => {
    const h = createInfraHasher(SECRET);
    expect(h.keyId).toBe(createHmac('sha256', SECRET).update('key-id').digest('hex').slice(0, 8));
    expect(h.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(createInfraHasher('z'.repeat(32)).keyId).not.toBe(h.keyId);
    expect(JSON.stringify(h)).not.toContain(SECRET);
  });
  it('rejects whitespace-only and trimmed-short secrets; length counts bytes', () => {
    expect(() => createInfraHasher(' '.repeat(40))).toThrow(/infra_secret_short/);
    expect(() => createInfraHasher(' ' + 'a'.repeat(20) + ' '.repeat(20))).toThrow(/infra_secret_short/);
    expect(() => createInfraHasher('é'.repeat(16))).not.toThrow();   // 32 bytes
  });
  it('has no fallback to any other secret: a missing or undefined secret throws', () => {
    expect(() => createInfraHasher(undefined)).toThrow(/infra_secret_short/);
    expect(() => createInfraHasher('')).toThrow(/infra_secret_short/);
  });
});
