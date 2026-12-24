// plan K1 Task 2: ids, keyed hashes, JWK + thumbprint, the reason-code catalogue and the trust result.
import { describe, it, expect } from 'vitest';
import { letterIdFor, randomLetterId, letterIdRe, toUpperLetters } from '../ids.js';
import { createKeyedHasher, KEYED_HASH_RE, HASH_KINDS } from '../hashing.js';
import { normalizePublicJwk, jwkThumbprint, publicJwkOf, KEY_ID_RE } from '../jwk.js';
import { trustResultOf, classOf, INVALID_CODES, UNVERIFIED_CODES, INFO_CODES, REASON_CODE_RE, normalizeCodes } from '../reason-codes.js';
import { testKey } from './helpers.js';

describe('ids', () => {
  it('deterministic, digit-free, prefix-checked', () => {
    const a = letterIdFor('KOP-', 'operator:x');
    expect(a).toBe(letterIdFor('KOP-', 'operator:x'));
    expect(a).not.toBe(letterIdFor('KOP-', 'operator:y'));
    expect(letterIdRe('KOP-').test(a)).toBe(true);
    expect(/\d/.test(a.slice(4))).toBe(false);
    expect(letterIdRe('KRQ-').test(randomLetterId('KRQ-'))).toBe(true);
    expect(toUpperLetters('0f9a')).toBe('APJK');
    expect(() => letterIdFor('kop-', 'x')).toThrow(/id_prefix_invalid/);
  });
});

describe('keyed hashes', () => {
  const h = createKeyedHasher('ab'.repeat(32));
  it('one prefix per kind, digit-free body, null for empty, secret required (no fallback)', () => {
    for (const kind of Object.keys(HASH_KINDS)) expect(KEYED_HASH_RE.test(h.hash(kind, 'v'))).toBe(true);
    expect(h.hash('principal', 'BYR-ABCDEFGHIJ')).toMatch(/^kpr_[a-p]{32}$/);
    expect(h.hash('principal', '')).toBeNull();
    expect(h.hash('nonce', 'x')).not.toBe(createKeyedHasher('cd'.repeat(32)).hash('nonce', 'x'));
    expect(h.hash('ip', 'x')).not.toBe(h.hash('nonce', 'x'));
    expect(h.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(() => createKeyedHasher('')).toThrow(/hash_key_invalid/);
    expect(() => createKeyedHasher('ab'.repeat(31))).toThrow(/hash_key_invalid/);
    expect(() => h.hash('email', 'x')).toThrow(/hash_kind_unknown/);
  });
});

describe('Ed25519 JWK', () => {
  it('thumbprint (RFC 7638 member order) of the label-derived test key (self-generated values) and the 43-char grammar', () => {
    const k = testKey('agent-key-1');
    expect(k.publicJwk).toEqual({ kty: 'OKP', crv: 'Ed25519', x: 'SKri8UbzVYF9OaCaf7Iwl_Yt8a6yoYQg7NsunmUUIpo' });
    expect(jwkThumbprint(k.publicJwk)).toBe('H3kMH6EYvuvcQEMc6EjqWoWSjP87GzGLT4HkK2nF-1Q');
    expect(KEY_ID_RE.test(k.keyid)).toBe(true);
    expect(publicJwkOf(k.privateKey)).toEqual(k.publicJwk);   // a private KeyObject never leaks `d`
  });
  it('refuses private material, other key types, extra members and bad lengths', () => {
    const j = testKey('agent-key-1').publicJwk;
    expect(() => normalizePublicJwk({ ...j, d: 'AAAA' })).toThrow(/jwk_private_material/);
    expect(() => normalizePublicJwk({ ...j, kty: 'EC' })).toThrow(/jwk_invalid/);
    expect(() => normalizePublicJwk({ ...j, crv: 'X25519' })).toThrow(/jwk_invalid/);
    expect(() => normalizePublicJwk({ ...j, kid: 'x' })).toThrow(/jwk_invalid/);
    expect(() => normalizePublicJwk({ ...j, x: j.x.slice(0, 42) })).toThrow(/jwk_invalid/);
    expect(() => normalizePublicJwk(null)).toThrow(/jwk_invalid/);
  });
});

describe('trust result', () => {
  it('invalid beats unverified beats verified; info codes never degrade', () => {
    expect(trustResultOf([])).toBe('verified');
    expect(trustResultOf(['reservation_ok', 'operator_restricted'])).toBe('verified');
    expect(trustResultOf(['unknown_key'])).toBe('unverified');
    expect(trustResultOf(['replay_check_unavailable', 'operator_pending'])).toBe('unverified');
    expect(trustResultOf(['unknown_key', 'signature_invalid'])).toBe('invalid');
  });
  it('an unknown code is a programming error, never a silent pass', () => {
    expect(() => trustResultOf(['probably_fine'])).toThrow(/reason_code_unknown/);
    expect(() => trustResultOf('replay')).toThrow(/codes_not_array/);
  });
  it('the three classes are disjoint, code-shaped and complete for the spec cases', () => {
    const all = [...INVALID_CODES, ...UNVERIFIED_CODES, ...INFO_CODES];
    expect(new Set(all).size).toBe(all.length);
    for (const c of all) expect(REASON_CODE_RE.test(c), c).toBe(true);
    for (const c of ['signature_invalid', 'key_revoked', 'key_expired', 'replay', 'created_too_old', 'created_in_future', 'cumulative_cap_exceeded', 'mandate_revoked', 'mandate_expired', 'over_per_purchase_cap']) expect(classOf(c), c).toBe('invalid');
    for (const c of ['signature_missing', 'unknown_key', 'operator_not_active', 'replay_check_unavailable', 'dependency_unavailable']) expect(classOf(c), c).toBe('unverified');
    expect(normalizeCodes(['b', 'a', 'b'])).toEqual(['a', 'b']);
  });
});
