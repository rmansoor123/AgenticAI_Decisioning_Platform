// Task 4 (rulings 4-6): topics derived from the privacy guard, the hash-key rule, the synthetic BIN table, masks.
import { describe, it, expect } from 'vitest';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC, INGESTION_GROUP, ACCOUNT_FIELD, BUYER_ID_RE } from '../constants.js';
import { isPrivateTopic, PRIVATE_TOPICS } from '../../../streaming/private-topics.js';
import { resolvePaymentsHashKey } from '../hash-key.js';
import { BINS, BIN_TABLE_VERSION, binInfo, SCA_COUNTRIES } from '../bins.js';
import { CARD_TYPES } from '../../../agents/core/payment-risk/vocabulary.js';
import { maskBuyerId, maskLast4 } from '../mask.js';
import { TEST_KEY } from './helpers/events.js';

describe('constants', () => {
  it('the three payments topics are private and come from the streaming module', () => {
    expect([CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC]).toEqual(['payments.checkout', 'payments.issuer', 'payments.disputes']);
    for (const t of [CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC]) expect(isPrivateTopic(t)).toBe(true);
    expect(PRIVATE_TOPICS).toContain('auth.events');
    expect(INGESTION_GROUP).toBe('payments-ingestion');
    expect(ACCOUNT_FIELD).toBe('buyerId');
    expect(BUYER_ID_RE.test('BYR-ABCDEFGHIJ')).toBe(true);
  });
});

describe('resolvePaymentsHashKey (ruling 4)', () => {
  it('missing, blank and malformed keys are refused with a code and no value', () => {
    expect(resolvePaymentsHashKey({})).toEqual({ ok: false, reason: 'hash_key_missing' });
    expect(resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: '   ' })).toEqual({ ok: false, reason: 'hash_key_missing' });
    const bad = resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: 'not-hex-' + 'a'.repeat(56) });
    expect(bad).toEqual({ ok: false, reason: 'hash_key_invalid' });
    expect(resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: 'ab'.repeat(31) })).toEqual({ ok: false, reason: 'hash_key_invalid' });
  });
  it('no result, error or thrown object ever contains the key or a part of it', () => {
    const secrets = ['not-hex-' + 'a'.repeat(56), 'ab'.repeat(31), TEST_KEY + 'zz'];
    for (const k of secrets) {
      const r = resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: k });
      expect(r.ok).toBe(false);
      expect(Object.keys(r)).toEqual(['ok', 'reason']);
      expect(JSON.stringify(r)).not.toContain(k.slice(0, 8));
    }
    const good = resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: TEST_KEY });
    expect(good.keyId).not.toContain(TEST_KEY.slice(0, 8));
    expect(good.keyId).toHaveLength(8);
  });
  it('a 64-hex key resolves with a key id; there is no fallback to other secrets', () => {
    const r = resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: ` ${TEST_KEY}\n` });
    expect(r).toMatchObject({ ok: true, secret: TEST_KEY });
    expect(r.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(resolvePaymentsHashKey({ SAFETY_ADMIN_TOKEN: 'x'.repeat(64), ATO_INFRA_HASH_KEY: TEST_KEY })).toEqual({ ok: false, reason: 'hash_key_missing' });
  });
});

describe('synthetic BIN table (ruling 5)', () => {
  it('is marked synthetic, uses 99xxxx BINs only, is unique and covers every card type', () => {
    expect(BIN_TABLE_VERSION).toBe('synthetic-bins-v1');
    expect(BINS).toHaveLength(24);
    expect(new Set(BINS.map(b => b.bin)).size).toBe(24);
    for (const b of BINS) { expect(b.bin).toMatch(/^99\d{4}$/); expect(b.issuer).toMatch(/^Synthetic Issuer \d{2}$/); expect(CARD_TYPES).toContain(b.type); }
    for (const t of CARD_TYPES) expect(BINS.some(b => b.type === t)).toBe(true);
    expect(new Set(BINS.map(b => b.country)).size).toBe(14);
    for (const c of SCA_COUNTRIES) expect(BINS.some(b => b.country === c)).toBe(true);
  });
  it('binInfo resolves known BINs only', () => {
    expect(binInfo('990001')).toMatchObject({ brand: 'visa', type: 'credit', country: 'US' });
    expect(binInfo('411111')).toBeNull();
    expect(binInfo(null)).toBeNull();
  });
});

describe('masks', () => {
  it('buyer ids keep the prefix and last four; last 4 is shown behind dots', () => {
    expect(maskBuyerId('BYR-ABCDEFGHIJ')).toBe('BYR-…GHIJ');
    expect(maskBuyerId('SLR-1')).toBeNull();
    expect(maskLast4('4242')).toBe('•••• 4242');
    expect(maskLast4('42')).toBe('••••');
  });
});
