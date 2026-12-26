// seller plan S2 Task 1: keyed fingerprints; no raw value and no key ever leaves.
import { createHmac } from 'crypto';
import { describe, it, expect } from 'vitest';
import { FINGERPRINT_RE, fingerprintsOf } from '../fingerprint.js';
import { KINDS, unreadableKinds } from '../kinds.js';

const key = 'a1'.repeat(32);
const SELLER = Object.freeze({
  sellerId: 'SLR-1', businessName: 'Amber Crate Ltd', businessRegistrationNumber: 'REG-2019-48213', taxId: '94-8372019', email: 'ann.lee@shop-one.example', phone: '+1-212-555-0123', country: 'US',
  address: '700 Commerce St, Austin, TX 73301', documentNumber: 'P94837201', accountNumber: '4837201955', routingNumber: '021000021', ipAddress: '198.18.4.9', website: 'https://shop-one.example',
});

describe('fingerprintsOf', () => {
  it('gives one keyed print per kind, sorted, and nothing else', () => {
    const prints = fingerprintsOf(SELLER, { key });
    expect(prints.map(p => p.kind)).toEqual(Object.keys(KINDS).sort());
    for (const p of prints) { expect(Object.keys(p)).toEqual(['kind', 'fingerprint']); expect(p.fingerprint).toMatch(FINGERPRINT_RE); }
    expect(new Set(prints.map(p => p.fingerprint)).size).toBe(10);
  });
  it('is HMAC-SHA-256 under its own prefix', () => {
    const hex = createHmac('sha256', Buffer.from(key, 'hex')).update('seller-link:v1:taxId:948372019').digest('hex').slice(0, 32);
    const letters = [...hex].map(c => 'abcdefghijklmnop'[parseInt(c, 16)]).join('');
    expect(fingerprintsOf({ taxId: '94 8372019' }, { key })).toEqual([{ kind: 'taxId', fingerprint: `slk_${letters}` }]);
  });
  it('the same number in two fields has two prints, and another key gives others', () => {
    const [a, b] = fingerprintsOf({ taxId: '948372019', documentNumber: '948372019' }, { key });
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(fingerprintsOf({ taxId: '948372019' }, { key: 'b2'.repeat(32) })[0].fingerprint).not.toBe(b.fingerprint);
  });
  it('does not depend on the order of the fields and has no duplicates', () => {
    expect(fingerprintsOf(Object.fromEntries(Object.entries(SELLER).reverse()), { key })).toEqual(fingerprintsOf(SELLER, { key }));
    const two = fingerprintsOf({ country: 'US', businessRegistrationNumber: '5049817', registrationNumber: '504 9817' }, { key });
    expect(two).toHaveLength(1);
  });
  it('is null without a usable key, also when there is nothing to compare', () => {
    for (const seller of [SELLER, {}, null]) {
      for (const k of [undefined, null, '', 'short', 'z'.repeat(64), `${key}a1`, 5, {}, Buffer.from(key, 'hex')]) expect(fingerprintsOf(seller, { key: k })).toBe(null);
      expect(fingerprintsOf(seller)).toBe(null);
      expect(fingerprintsOf(seller, null)).toBe(null);
    }
  });
  it('is empty with a key when no detail can be compared', () => {
    for (const s of [{}, { country: 'US', kycVerified: true }, { taxId: 'n/a' }, { taxId: '94-83*****' }]) expect(fingerprintsOf(s, { key })).toEqual([]);
  });
  it('is empty for something that is no seller', () => {
    for (const s of [undefined, null, '', 'x', 5, true, [], [SELLER], () => SELLER]) expect(fingerprintsOf(s, { key })).toEqual([]);
  });
  it('returns neither a raw value nor the key', () => {
    const text = JSON.stringify(fingerprintsOf(SELLER, { key }));
    for (const v of [key, ...Object.values(SELLER).filter(v => v !== 'US')]) expect(text.toLowerCase()).not.toContain(v.toLowerCase());
    expect(text).not.toMatch(/\d/);
  });
});

describe('hostile input', () => {
  it('reads own plain fields only and runs no code of the input', () => {
    expect(fingerprintsOf(Object.create(SELLER), { key })).toEqual([]);
    expect(fingerprintsOf(JSON.parse('{"__proto__":{"taxId":"948372019"},"constructor":{"taxId":"948372019"}}'), { key })).toEqual([]);
    const secret = 'secret 948372019';
    const trap = { get taxId() { throw new Error(secret); }, email: { toString() { throw new Error(secret); } }, address: { get street() { throw new Error(secret); }, city: 'Austin' } };
    expect(fingerprintsOf(trap, { key })).toEqual([]);
    for (const country of ['__proto__', 'constructor', 'toString', { toString: () => 'US' }]) expect(fingerprintsOf({ country, phone: '(212) 555-0123', address: { __proto__: null, constructor: 'x' } }, { key })).toEqual([]);
    expect({}.taxId).toBe(undefined);
  });
  it('names the unreadable kinds only', () => {
    const secret = '94-83****';
    expect(unreadableKinds({ ...SELLER, taxId: secret, accountNumber: { secret } })).toEqual(['taxId', 'bankAccount']);
    expect(unreadableKinds({ get taxId() { throw new Error(secret); } })).toEqual([]);
    expect(unreadableKinds(SELLER)).toEqual([]);
  });
  it('stays fast with texts of 1 MB', () => {
    const start = performance.now();
    for (const unit of ['1', 'a', ' ', '-', '.', '1 ', '+', 'a@', '1/', '$U-', 'EIN ', 'NO ', '\u200b', '𝟗', '\u0301', '：']) {
      const long = unit.repeat(Math.ceil(1_000_000 / unit.length));
      const seller = Object.fromEntries([...Object.keys(SELLER), 'registrationNumber'].map(f => [f, long]));
      expect(fingerprintsOf({ ...seller, idVerification: { extractedData: { documentNumber: long, address: long } } }, { key })).toEqual([]);
      expect(fingerprintsOf({ address: { street: long, city: long }, country: long }, { key })).toEqual([]);
    }
    for (const n of [64, 200, 254, 300]) for (const unit of ['1', ' ', '1 ', '1-', '-.', "'", 'a.', 'EIN ', 'TAX NO ', 'A/C ', '\u200b', '𝟗', 'ABA-']) fingerprintsOf(Object.fromEntries(Object.keys(SELLER).map(f => [f, unit.repeat(n).slice(0, n)])), { key });
    fingerprintsOf({ address: Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`k${i}`, 'x'])) }, { key });
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
