// Task 1 (rulings 3, 4): keyed hashing in a digit-free alphabet, the PAN guard and the band order.
import { describe, it, expect } from 'vitest';
import { createKeyedHasher, toLetters, normalizeAddress, HASH_KINDS, KEYED_HASH_RE, HASH_SECRET_RE, HASH_BODY_RE_SOURCE, hashRe } from '../hashing.js';
import { luhnValid, findPanLike } from '../pan-guard.js';
import { BANDS, BAND_RANK, maxBand, atLeast } from '../bands.js';
import { withCheckDigit } from './helpers/luhn.js';
import { FRAUD_DECLINE_CODES, DECLINE_CODES, LIABILITY_SHIFT_OUTCOMES, THREE_DS_OUTCOMES, FAILED_THREE_DS } from '../vocabulary.js';

const KEY = 'ab'.repeat(32);

describe('createKeyedHasher', () => {
  it('requires exactly 64 hex characters and never echoes the secret', () => {
    for (const bad of [undefined, '', 'ab'.repeat(31), 'zz'.repeat(32), 'ab'.repeat(33)]) {
      let err = null;
      try { createKeyedHasher(bad); } catch (e) { err = e; }
      expect(err?.code).toBe('hash_key_invalid');
      if (bad) expect(String(err.message)).not.toContain(bad);
    }
    expect(HASH_SECRET_RE.test(KEY)).toBe(true);
    expect(() => createKeyedHasher(` ${KEY.toUpperCase()} `)).not.toThrow();
  });
  it('hashes each kind with its prefix, 32 letters a-p, no digit, deterministically', () => {
    const h = createKeyedHasher(KEY);
    for (const [kind, prefix] of Object.entries(HASH_KINDS)) {
      const v = h.hash(kind, '100.72.0.1');
      expect(v.startsWith(prefix)).toBe(true);
      expect(v).toMatch(KEYED_HASH_RE);
      expect(v.slice(4)).toMatch(/^[a-p]{32}$/);
      expect(v).not.toMatch(/\d/);
      expect(h.hash(kind, '100.72.0.1')).toBe(v);
    }
    expect(h.hash('card', 'x')).not.toBe(h.hash('address', 'x').replace('adr_', 'cfp_'));   // kind is part of the input
    expect(createKeyedHasher('cd'.repeat(32)).hash('ip', '100.72.0.1')).not.toBe(h.hash('ip', '100.72.0.1'));
    expect(h.hash('ip', '')).toBeNull();
    expect(h.hash('ip', null)).toBeNull();
    expect(() => h.hash('pan', 'x')).toThrow(/hash_kind_unknown/);
  });
  it('exposes a non-reversible 8-hex key id', () => {
    const h = createKeyedHasher(KEY);
    expect(h.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(KEY).not.toContain(h.keyId);
    expect(createKeyedHasher(KEY).keyId).toBe(h.keyId);
  });
  it('toLetters maps every hex nibble to a-p; normalizeAddress folds case and space', () => {
    expect(toLetters('0123456789abcdef')).toBe('abcdefghijklmnop');
    expect(normalizeAddress('  12  Main   ST\n')).toBe('12 main st');
  });
});

describe('hash format single source (A4)', () => {
  it('exports the digit-free body and a per-kind anchored regex derived from it', () => {
    expect(HASH_BODY_RE_SOURCE).toBe('[a-p]{32}');
    const h = createKeyedHasher(KEY);
    for (const [kind, prefix] of Object.entries(HASH_KINDS)) {
      const re = hashRe(kind);
      expect(re.test(h.hash(kind, 'v'))).toBe(true);
      expect(re.source).toBe(`^${prefix}${HASH_BODY_RE_SOURCE}$`);
      // another kind's hash, a digit in the body, a short body and trailing text are all rejected
      const other = Object.keys(HASH_KINDS).find(k => k !== kind);
      expect(re.test(h.hash(other, 'v'))).toBe(false);
      expect(re.test(prefix + 'a'.repeat(31) + '1')).toBe(false);
      expect(re.test(prefix + 'a'.repeat(31))).toBe(false);
      expect(re.test(prefix + 'a'.repeat(32) + 'a')).toBe(false);
    }
    expect(() => hashRe('pan')).toThrow(/hash_kind_unknown/);
  });
});

describe('PAN guard', () => {
  const pan = withCheckDigit('4' + '1'.repeat(14));           // 16 digits, Luhn-valid, built at runtime
  it('luhnValid accepts the built number and rejects a changed digit and short or non-digit input', () => {
    expect(luhnValid(pan)).toBe(true);
    expect(luhnValid(pan.slice(0, -1) + ((Number(pan.slice(-1)) + 1) % 10))).toBe(false);
    expect(luhnValid('123')).toBe(false);
    expect(luhnValid('abcd'.repeat(4))).toBe(false);
  });
  it('flags any run of 13+ digits (spaces or hyphens allowed), anywhere, by key path only', () => {
    const spaced = pan.replace(/(\d{4})(?=\d)/g, '$1 ');
    const dashed = pan.replace(/(\d{4})(?=\d)/g, '$1-');
    expect(findPanLike({ a: { b: `card ${pan}` } })).toBe('a.b');
    expect(findPanLike({ note: spaced })).toBe('note');
    expect(findPanLike({ list: ['ok', dashed] })).toBe('list.1');
    expect(findPanLike({ n: 2e12 })).toBe('n');                                // |n| >= 1e12
    expect(findPanLike({ [`k${'7'.repeat(13)}`]: 1 })).toBe('<key>');           // keys are checked too
    expect(findPanLike({ x: '1'.repeat(13) })).toBe('x');                     // not Luhn-checked: any 13-digit run
    const found = findPanLike({ secret: pan });
    expect(found).not.toContain(pan);
  });
  it('passes ISO timestamps, 6-digit BINs, last 4, amounts, 12-digit runs and digit-free hashes', () => {
    expect(findPanLike({ ts: '2026-12-16T12:00:00.000Z', bin: '990001', last4: '1234', amount: { value: 49.99 }, id: 'CHK-ABCDEFGH-000123', n: '1'.repeat(12), fp: 'cfp_' + 'a'.repeat(32) })).toBeNull();
  });
});

describe('PAN guard hardening (review round 1)', () => {
  const pan = withCheckDigit('4' + '1'.repeat(14));
  const groups = pan.match(/\d{4}/g);
  const nd = (zero) => pan.replace(/\d/g, (d) => String.fromCodePoint(zero + Number(d)));
  it('flags a PAN under every separator and digit-script bypass, by key path', () => {
    const variants = {
      dots: groups.join('.'), slashes: groups.join('/'), underscores: groups.join('_'), doubleSpace: groups.join('  '),
      spacedDash: groups.join(' - '), tabs: groups.join('\t'), nbsp: groups.join('\u00a0'), enDash: groups.join('\u2013'),
      zeroWidth: pan.split('').join('\u200b'), fullWidth: nd(0xff10), arabicIndic: nd(0x0660), mathBold: nd(0x1d7ce)
    };
    for (const [name, v] of Object.entries(variants)) expect(findPanLike({ note: `x ${v} y` }), name).toBe('note');
  });
  it('flags a PAN separated by Hangul fillers and by stacked combining marks', () => {
    const marks = '\u0301'.repeat(5);
    for (const sep of ['\u3164', '\u115f', marks, ' ' + marks, '\u3164\u115f\u3164\u115f\u3164']) {
      expect(findPanLike({ note: groups.join(sep) }), JSON.stringify(sep)).toBe('note');
    }
  });
  it('still passes timestamps, IPv4, digit-free ids, hashes and money (non-vacuity)', () => {
    expect(findPanLike({ ts: '2026-12-16T01:17:00.123Z', ip: '100.72.0.1', ip2: '192.168.100.200', id: 'CHK-ABCDEFGH-000123',
      fp: 'ipk_' + 'a'.repeat(32), money: '$1,234,567.89', amt: 49.99, ph: '+1 (555) 010-0199' })).toBeNull();
  });
  it('fails closed past the depth cap (PAN at depth 10, and a deep PAN-free object)', () => {
    const nest = (leaf, n) => { let o = leaf; for (let i = 0; i < n; i++) o = { k: o }; return o; };
    expect(findPanLike(nest({ pan }, 9))).toMatch(/too_deep$/);
    expect(findPanLike(nest({ ok: 'fine' }, 12))).toMatch(/too_deep$/);
    const cyc = {}; cyc.self = cyc;
    expect(findPanLike(cyc)).toMatch(/too_deep$/);
    expect(findPanLike(nest({ ok: 'fine' }, 5))).toBeNull();
  });
  it('luhnValid and bigint handle non-string input', () => {
    expect(luhnValid(1234567890123)).toBe(false);
    expect(findPanLike({ n: 10n ** 13n })).toBe('n');
  });
});

describe('bands and vocabulary', () => {
  it('orders low < grey < high < critical', () => {
    expect(BANDS).toEqual(['low', 'grey', 'high', 'critical']);
    expect(BAND_RANK.critical).toBeGreaterThan(BAND_RANK.high);
    expect(maxBand('grey', 'high')).toBe('high');
    expect(maxBand('critical', 'low')).toBe('critical');
    expect(atLeast('high', 'high')).toBe(true);
    expect(atLeast('grey', 'high')).toBe(false);
  });
  it('fraud decline codes are decline codes; liability shift needs an authenticated 3-D Secure outcome', () => {
    for (const c of FRAUD_DECLINE_CODES) expect(DECLINE_CODES).toContain(c);
    for (const o of [...LIABILITY_SHIFT_OUTCOMES, ...FAILED_THREE_DS]) expect(THREE_DS_OUTCOMES).toContain(o);
    expect(LIABILITY_SHIFT_OUTCOMES).toEqual(['frictionless', 'challenge_passed']);
  });
});
