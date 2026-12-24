// plan K1 Task 2: ids, keyed hashes, JWK + thumbprint, the reason-code catalogue and the trust result.
import { describe, it, expect } from 'vitest';
import { createPublicKey, generateKeyPairSync, verify } from 'crypto';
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
  it('a seed that is not a non-empty string is refused with a coded error', () => {
    for (const seed of [undefined, null, '', 42, { a: 1 }, ['x']]) {
      expect(() => letterIdFor('KOP-', seed), String(seed)).toThrow(expect.objectContaining({ code: 'id_seed_invalid', message: 'id_seed_invalid' }));
    }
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
  it('a non-string value is refused and never appears in the error; null, undefined and empty stay null', () => {
    for (const value of [{ a: 1 }, ['x'], 42, 0, false, Symbol('s')]) {
      expect(() => h.hash('ip', value), typeof value).toThrow(expect.objectContaining({ code: 'hash_value_invalid', message: 'hash_value_invalid' }));
    }
    for (const value of [null, undefined, '']) expect(h.hash('ip', value)).toBeNull();
  });
  it('an inherited property name is not a hash kind', () => {
    for (const kind of ['constructor', '__proto__', 'toString']) expect(() => h.hash(kind, 'x'), kind).toThrow(/hash_kind_unknown/);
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
  it('thumbprint of the published RFC 8037 A.3 key', () => {
    expect(jwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' })).toBe('kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k');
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
  it('publicJwkOf accepts a private and a public KeyObject and gives the same JWK', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    expect(publicJwkOf(publicKey)).toEqual(publicJwkOf(privateKey));
    expect(Object.keys(publicJwkOf(publicKey)).sort()).toEqual(['crv', 'kty', 'x']);
  });
});

describe('weak Ed25519 keys', () => {
  const jwkOf = (hex) => ({ kty: 'OKP', crv: 'Ed25519', x: Buffer.from(hex, 'hex').toString('base64url') });
  const withSignBit = (hex) => { const b = Buffer.from(hex, 'hex'); b[31] |= 0x80; return b.toString('hex'); };
  const IDENTITY = `01${'00'.repeat(31)}`;
  const SMALL_ORDER = [
    '00'.repeat(32), IDENTITY, `ec${'ff'.repeat(30)}7f`,
    '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
    'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
    `ed${'ff'.repeat(30)}7f`, `ee${'ff'.repeat(30)}7f`   // non-canonical 0 (p) and 1 (p + 1)
  ].flatMap(hex => [hex, withSignBit(hex)]);

  it('refuses all 14 small-order encodings', () => {
    expect(new Set(SMALL_ORDER).size).toBe(14);
    for (const hex of SMALL_ORDER) expect(() => normalizePublicJwk(jwkOf(hex)), hex).toThrow(/jwk_invalid/);
  });
  it('refuses a non-canonical y that is not small-order (p + 3), with either sign bit', () => {
    const hex = `f0${'ff'.repeat(30)}7f`;
    for (const h of [hex, withSignBit(hex)]) expect(() => normalizePublicJwk(jwkOf(h)), h).toThrow(/jwk_invalid/);
  });
  it('accepts generated keys', () => {
    for (let i = 0; i < 64; i++) {
      const jwk = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
      expect(normalizePublicJwk(jwk)).toEqual({ kty: 'OKP', crv: 'Ed25519', x: jwk.x });
    }
  });
  it('why: Node verifies a signature nobody made under the identity key, so the key itself must be refused', () => {
    const forged = Buffer.concat([Buffer.from(IDENTITY, 'hex'), Buffer.alloc(32)]);   // R = identity, S = 0
    const key = createPublicKey({ key: jwkOf(IDENTITY), format: 'jwk' });
    expect(verify(null, Buffer.from('any message at all'), key, forged)).toBe(true);
    expect(() => normalizePublicJwk(jwkOf(IDENTITY))).toThrow(/jwk_invalid/);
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
    expect(() => trustResultOf(['signature_invalid', 'probably_fine'])).toThrow(/reason_code_unknown/);
    expect(() => trustResultOf(new Array(1)), 'array hole').toThrow(/reason_code_unknown/);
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
