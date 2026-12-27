// buyer risk B3a: which values of a buyer are compared, and their fingerprints.
import { describe, it, expect } from 'vitest';
import { createKeyedHasher } from '../../../../agents/core/payment-risk/hashing.js';
import { fingerprintsOf as sellerFingerprintsOf } from '../../../seller-risk/links/fingerprint.js';
import { valuesOf, buyerIdOf, SOURCES } from '../kinds.js';
import { FINGERPRINT_RE, keyIdOf, fingerprintOf } from '../fingerprint.js';

const KEY = 'ab'.repeat(32), OTHER = 'cd'.repeat(32);
const NOW = Date.parse('2026-12-20T00:00:00.000Z');
const at = (day) => `2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`;
const row = (data, created_at = at(1)) => ({ data, created_at });
const of = (source, ...rows) => valuesOf(source, rows, { now: NOW });
const kinds = (r) => r.values.map(v => v.kind);
const hash = createKeyedHasher(KEY).hash;

describe('values of a transaction', () => {
  const DEVICE = 'k3Jd92mQpL0xYz7TbN4vRw81CsEuGhAi';
  it('reads device, address and internet address, and counts the rows with their first and last day', () => {
    const { values } = of('transactions', row({ deviceFingerprint: DEVICE, ipAddress: '81.2.69.142', timestamp: at(3) }), row({ deviceFingerprint: ` ${DEVICE} `, shippingAddress: '12 Hill  Road, Leeds', createdAt: at(1) }));
    expect(values).toEqual([
      { kind: 'device', value: DEVICE, rows: 2, firstAt: at(1), lastAt: at(3) },
      { kind: 'shippingAddress', value: '12 hill road leeds', rows: 1, firstAt: at(1), lastAt: at(1) },
      { kind: 'ip', value: '81.2.69.142', rows: 1, firstAt: at(3), lastAt: at(3) },
    ]);
  });
  it('compares no placeholder, no private address and nothing that is no text, and says what it could not read', () => {
    for (const deviceFingerprint of [null, undefined, '', 'unknown', 'N/A', '0000000000', 'device', 'aaaaaaaaaaaa']) expect(of('transactions', row({ deviceFingerprint }))).toEqual({ values: [], unreadable: [] });
    for (const ipAddress of ['10.1.2.3', '192.168.0.4', '127.0.0.1', '::1', '100.70.1.1', '::ffff:10.1.2.3']) expect(of('transactions', row({ ipAddress }))).toEqual({ values: [], unreadable: [] });
    expect(of('transactions', row({ deviceFingerprint: { a: 1 }, ipAddress: 'somewhere', shippingAddress: 'Leeds' }))).toEqual({ values: [], unreadable: ['device', 'shippingAddress', 'ip'] });
  });
  it('placeholders of programs are no device, whoever sends them: they would link strangers', () => {
    const md5 = 'd41d8cd98f00b204e9800998ecf8427e', sha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    for (const deviceFingerprint of ['unknown-device', 'Unknown_Device', 'not-available', 'undefined-undefined', '[object Object]', '1234567890', 'test-device', 'placeholder', 'unavailable', 'not_provided', 'No device', 'fingerprint', '12345678', md5, md5.toUpperCase(), sha]) expect(of('transactions', row({ deviceFingerprint }))).toEqual({ values: [], unreadable: [] });
    expect(buyerIdOf('1234567890')).toBe('1234567890');
  });
  it('a device needs eight characters, an address ten and a number', () => {
    const one = (data) => { const r = of('transactions', row(data)); return [r.values.length, r.unreadable]; };
    expect([one({ deviceFingerprint: 'a1b2c3d' }), one({ deviceFingerprint: 'a1b2c3d4' })]).toEqual([[0, ['device']], [1, []]]);
    expect([one({ shippingAddress: 'Hill Road, Leeds' }), one({ shippingAddress: '1 Hill Rd' }), one({ shippingAddress: '1 Hill Rd.X' })]).toEqual([[0, ['shippingAddress']], [0, ['shippingAddress']], [1, []]]);
  });
  it('one internet address in two notations is one; capitals of a device are kept', () => {
    expect(of('transactions', row({ ipAddress: '2A00:1450::0001' }), row({ ipAddress: '2a00:1450::1' }), row({ ipAddress: '::ffff:81.2.69.142' }), row({ ipAddress: '81.2.69.142' })).values.map(v => [v.value, v.rows])).toEqual([['2a00:1450::1', 2], ['81.2.69.142', 2]]);
    expect(of('transactions', row({ deviceFingerprint: DEVICE }), row({ deviceFingerprint: DEVICE.toLowerCase() })).values).toHaveLength(2);
  });
  it('a row about money that goes the other way is no use by the buyer', () => {
    for (const type of ['REFUND', 'PAYOUT', 'adjustment']) expect(of('transactions', row({ type, deviceFingerprint: DEVICE })).values).toEqual([]);
    expect(of('transactions', row({ type: 'CHARGEBACK', deviceFingerprint: DEVICE })).values).toHaveLength(1);
  });
  it('an unreadable or future date is replaced by the time at which the row was stored', () => {
    for (const timestamp of ['soon', '2030-01-01T00:00:00.000Z', 7]) expect(of('transactions', row({ deviceFingerprint: DEVICE, timestamp }, new Date(at(5)))).values[0]).toMatchObject({ firstAt: at(5), lastAt: at(5) });
  });
});

describe('values of a checkout', () => {
  it('takes only the keyed values that Payments stores', () => {
    const [card, device, ship, bill, ip] = [['card', 'a'], ['device', 'b'], ['address', 'c'], ['address', 'd'], ['ip', 'e']].map(([k, v]) => hash(k, v));
    expect(kinds(of('pay_checkouts', row({ cardFingerprint: card, deviceKey: device, shippingHash: ship, billingHash: bill, ipKey: ip, ts: at(2) })))).toEqual(['card', 'device', 'shippingAddress', 'billingAddress', 'ip']);
    expect(of('pay_checkouts', row({ cardFingerprint: device, last4: '1111', cardToken: 'ctok_x', pendingCheckout: true }))).toEqual({ values: [], unreadable: ['card'] });
  });
});

describe('fingerprints', () => {
  it('are keyed, have their own prefix and purpose, and differ by kind', () => {
    const print = fingerprintOf('device', 'x'.repeat(20), KEY);
    expect(print).toMatch(FINGERPRINT_RE);
    expect(print.startsWith('blk_')).toBe(true);
    expect(fingerprintOf('ip', 'x'.repeat(20), KEY)).not.toBe(print);
    expect(fingerprintOf('device', 'x'.repeat(20), OTHER)).not.toBe(print);
    const [ip] = sellerFingerprintsOf({ ipAddress: '81.2.69.142' }, { key: KEY });
    expect(fingerprintOf('ip', '81.2.69.142', KEY).slice(4)).not.toBe(ip.fingerprint.slice(4));
  });
  it('have one form: the prefix and 32 letters from a to p', () => {
    expect(fingerprintOf('device', 'x'.repeat(20), KEY)).toMatch(/^blk_[a-p]{32}$/);
    for (const wrong of ['blk_', `blk_${'a'.repeat(31)}`, `blk_${'a'.repeat(33)}`, `blk_${'q'.repeat(32)}`, `dvk_${'a'.repeat(32)}`, ` blk_${'a'.repeat(32)}`]) expect(FINGERPRINT_RE.test(wrong)).toBe(false);
  });
  it('without a usable key there is none', () => {
    for (const key of [undefined, null, '', 'ab', 'x'.repeat(64)]) expect(keyIdOf(key)).toBeNull();
    expect(keyIdOf(KEY)).toMatch(/^v1:[0-9a-f]{8}$/);
    expect(keyIdOf(OTHER)).not.toBe(keyIdOf(KEY));
  });
});

it('a buyer without an id of its own is nobody', () => {
  for (const id of [undefined, null, '', '  ', 'undefined', 'Guest', 'anonymous', 'n/a', {}, NaN, 'a\nb', 'x'.repeat(201)]) expect(buyerIdOf(id)).toBeNull();
  expect([buyerIdOf(' BYR-1 '), buyerIdOf(7)]).toEqual(['BYR-1', '7']);
  expect(Object.keys(SOURCES)).toEqual(['transactions', 'pay_checkouts']);
});
