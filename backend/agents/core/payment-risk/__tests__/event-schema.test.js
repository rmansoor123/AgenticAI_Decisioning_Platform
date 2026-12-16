// Task 4 (rulings 3, 6): strict checkout / issuer validation; the PAN guard runs first; raw IP and device fingerprint
// come back beside the event, never inside it.
import { describe, it, expect } from 'vitest';
import { normalizeCheckoutEvent, normalizeIssuerEvent, IPV4_RE, CARD_FINGERPRINT_RE, ADDRESS_HASH_RE } from '../event-schema.js';
import { createKeyedHasher } from '../hashing.js';
import { withCheckDigit } from './helpers/luhn.js';

const h = createKeyedHasher('ab'.repeat(32));
const TS = '2026-12-10T12:00:00.000Z';
const ok = () => ({
  schemaVersion: 1, eventId: 'PCE-T-000001', checkoutId: 'CHK-T-000001', ts: TS, runId: 'PSIM-T', simulated: true, payer: 'ACC-ONE',
  account: { createdAt: '2026-01-02T00:00:00.000Z', country: 'US' }, merchantId: 'M-ONE',
  card: { token: 'ctok_' + 'a'.repeat(24), fingerprint: h.hash('card', 'v1'), bin: '990001', last4: '4242' },
  device: { fingerprint: 'dfp_' + 'k'.repeat(24) }, ip: '100.72.0.10', network: { ipCountry: 'US', networkType: 'residential' },
  billing: { hash: h.hash('address', 'a'), country: 'US' }, shipping: { hash: h.hash('address', 'b'), country: 'DE' },
  amount: { value: 49.99, currency: 'USD' }, items: { count: 2, resaleClass: 'high' }, channel: 'app'
});
const opts = { accountField: 'payer' };

describe('normalizeCheckoutEvent', () => {
  it('accepts a valid event; the account id comes from the injected field; ip and device stay transient', () => {
    const n = normalizeCheckoutEvent(ok(), opts);
    expect(n.ok).toBe(true);
    expect(n.event.accountId).toBe('ACC-ONE');
    expect(n.event.amount).toBe(49.99);
    expect(n.event.items).toEqual({ count: 2, resaleClass: 'high' });
    expect(JSON.stringify(n.event)).not.toContain('100.72.0.10');
    expect(JSON.stringify(n.event)).not.toContain('dfp_');
    expect(n.transient).toEqual({ ip: '100.72.0.10', deviceFingerprint: 'dfp_' + 'k'.repeat(24) });
  });
  it('rejects each malformed part with its own code', () => {
    const cases = [
      [(e) => { e.extra = 'x'; }, 'unknown_field'], [(e) => { e.schemaVersion = 2; }, 'schema_version'], [(e) => { e.simulated = false; }, 'not_simulated'],
      [(e) => { e.runId = 'bad run'; }, 'run_id'], [(e) => { e.eventId = ''; }, 'event_id'], [(e) => { e.checkoutId = 'X-1'; }, 'checkout_id'],
      [(e) => { e.ts = '2026-12-10'; }, 'ts'], [(e) => { e.payer = 'a b'; }, 'account_id'], [(e) => { e.account.createdAt = '2026-12-11T00:00:00.000Z'; }, 'account'],
      [(e) => { e.account.street = 'x'; }, 'account'], [(e) => { e.merchantId = ''; }, 'merchant_id'], [(e) => { e.card.token = 'tok_1'; }, 'card'],
      [(e) => { e.card.fingerprint = 'cfp_' + 'z'.repeat(32); }, 'card'], [(e) => { e.card.bin = 990001; }, 'card'], [(e) => { e.card.cvv = '123'; }, 'card'],
      [(e) => { e.device = { fingerprint: 'x' }; }, 'device'], [(e) => { e.ip = '999.1.1.1'; }, 'ip'], [(e) => { e.network.networkType = 'cable'; }, 'network'],
      [(e) => { e.billing.street = '1 Main St'; }, 'billing'], [(e) => { e.shipping.hash = 'plain address'; }, 'shipping'],
      [(e) => { e.amount.value = -1; }, 'amount'], [(e) => { e.amount.value = 10.001; }, 'amount'], [(e) => { e.amount.value = 50001; }, 'amount'],
      [(e) => { e.amount.currency = 'EUR'; }, 'amount'], [(e) => { e.items.count = 0; }, 'items'], [(e) => { e.items.resaleClass = 'gift'; }, 'items'],
      [(e) => { e.channel = 'phone'; }, 'channel']
    ];
    for (const [mutate, reason] of cases) { const e = ok(); mutate(e); expect(normalizeCheckoutEvent(e, opts), reason).toEqual({ ok: false, reason }); }
    expect(normalizeCheckoutEvent(null, opts)).toEqual({ ok: false, reason: 'not_an_object' });
  });
  it('a PAN-like value anywhere is rejected FIRST (before unknown_field), and the reason carries no value', () => {
    const pan = withCheckDigit('4' + '0'.repeat(14));
    for (const mutate of [(e) => { e.note = pan; }, (e) => { e.merchantId = `M ${pan}`; }, (e) => { e.card.bin = pan; }, (e) => { e.amount.value = 1e13; }]) {
      const e = ok(); mutate(e);
      const n = normalizeCheckoutEvent(e, opts);
      expect(n).toEqual({ ok: false, reason: 'pan_like_value' });
    }
  });
  it('a too-deep payload is rejected as pan_like_value (A15: any truthy findPanLike result)', () => {
    const e = ok();
    let deep = 'x'; for (let i = 0; i < 12; i++) deep = { n: deep };
    e.card.extra = deep;
    expect(normalizeCheckoutEvent(e, opts)).toEqual({ ok: false, reason: 'pan_like_value' });
    const i = { schemaVersion: 1, eventId: 'PIE-T-000001', checkoutId: 'CHK-T-000001', ts: TS, runId: 'PSIM-T', simulated: true, payer: 'ACC-ONE', decision: 'approved', responseCode: '00', threeDS: { outcome: 'frictionless' }, liabilityShift: true };
    i.threeDS = { outcome: 'frictionless', d: deep };
    expect(normalizeIssuerEvent(i, opts)).toEqual({ ok: false, reason: 'pan_like_value' });
  });
  it('ts: invalid is rejected; a valid non-canonical instant comes out canonical (A16)', () => {
    for (const bad of ['2026-13-40T12:00:00.000Z', '2026-02-30T12:00:00Z', '2026-12-10T12:00:00+02:00', 12345, null]) {
      expect(normalizeCheckoutEvent({ ...ok(), ts: bad }, opts), String(bad)).toEqual({ ok: false, reason: 'ts' });
    }
    expect(normalizeCheckoutEvent({ ...ok(), ts: '2026-12-10T12:00:00Z' }, opts).event.ts).toBe('2026-12-10T12:00:00.000Z');
    expect(normalizeCheckoutEvent({ ...ok(), ts: '2026-12-10T12:00:00.5Z' }, opts).event.ts).toBe('2026-12-10T12:00:00.500Z');
    const e = ok(); e.account.createdAt = '2026-01-02T00:00:00Z';
    expect(normalizeCheckoutEvent(e, opts).event.account.createdAt).toBe('2026-01-02T00:00:00.000Z');
  });
  it('ts and account.createdAt before 1970 are rejected (year floor)', () => {
    expect(normalizeCheckoutEvent({ ...ok(), ts: '1969-12-31T23:59:59Z' }, opts)).toEqual({ ok: false, reason: 'ts' });
    expect(normalizeCheckoutEvent({ ...ok(), ts: '0000-01-01T00:00:00Z' }, opts)).toEqual({ ok: false, reason: 'ts' });
    const e = ok(); e.account.createdAt = '1969-06-01T00:00:00Z';
    expect(normalizeCheckoutEvent(e, opts)).toEqual({ ok: false, reason: 'account' });
    const f = ok(); f.ts = '1970-01-01T00:00:00Z'; f.account.createdAt = '1970-01-01T00:00:00Z';
    expect(normalizeCheckoutEvent(f, opts).ok).toBe(true);
  });
  it('hash and ip formats are derived once: shared regexes accept keyed hashes only', () => {
    expect(CARD_FINGERPRINT_RE.test(h.hash('card', 'x'))).toBe(true);
    expect(CARD_FINGERPRINT_RE.test(h.hash('address', 'x'))).toBe(false);
    expect(ADDRESS_HASH_RE.test(h.hash('address', 'x'))).toBe(true);
    expect(IPV4_RE.test('100.72.0.10')).toBe(true);
    expect(IPV4_RE.test('256.1.1.1')).toBe(false);
  });
  it('the account field name must be a safe identifier', () => {
    expect(() => normalizeCheckoutEvent(ok(), { accountField: "x' OR 1" })).toThrow();
  });
});

describe('address-shaped ids (R2)', () => {
  const base = () => ({ schemaVersion: 1, eventId: 'PIE-T-000001', checkoutId: 'CHK-T-000001', ts: TS, runId: 'PSIM-T', simulated: true, payer: 'ACC-ONE', decision: 'approved', responseCode: '00', threeDS: { outcome: 'frictionless' }, liabilityShift: true });
  const bad = { ok: false, reason: 'id_address_shaped' };
  it('rejects an IPv4 or IPv6-shaped value in eventId, merchantId and the account id (checkout and issuer)', () => {
    for (const v of ['100.72.0.10', 'SLR-10.0.0.1', 'x-100.72.0.10-y', 'fe80::1', 'ACC:1']) {
      expect(normalizeCheckoutEvent({ ...ok(), eventId: v }, opts), `eventId ${v}`).toEqual(bad);
      expect(normalizeCheckoutEvent({ ...ok(), merchantId: v }, opts), `merchantId ${v}`).toEqual(bad);
      expect(normalizeCheckoutEvent({ ...ok(), payer: v }, opts), `payer ${v}`).toEqual(bad);
      expect(normalizeIssuerEvent({ ...base(), eventId: v }, opts), `issuer eventId ${v}`).toEqual(bad);
      expect(normalizeIssuerEvent({ ...base(), payer: v }, opts), `issuer payer ${v}`).toEqual(bad);
    }
  });
  it('still accepts ordinary ids, including dotted ids that are not dotted quads', () => {
    for (const v of ['ACC-ONE', 'ato.user.7', 'v1.2.3', 'M_1.2', '1.2.3']) {
      expect(normalizeCheckoutEvent({ ...ok(), eventId: v, merchantId: v, payer: v }, opts).ok, v).toBe(true);
      expect(normalizeIssuerEvent({ ...base(), eventId: v, payer: v }, opts).ok, v).toBe(true);
    }
  });
});

describe('normalizeIssuerEvent', () => {
  it('ts: invalid is rejected; a valid non-canonical instant comes out canonical (A16)', () => {
    const b = { schemaVersion: 1, eventId: 'PIE-T-000001', checkoutId: 'CHK-T-000001', ts: TS, runId: 'PSIM-T', simulated: true, payer: 'ACC-ONE', decision: 'approved', responseCode: '00', threeDS: { outcome: 'frictionless' }, liabilityShift: true };
    expect(normalizeIssuerEvent({ ...b, ts: '2026-02-30T12:00:00Z' }, opts)).toEqual({ ok: false, reason: 'ts' });
    expect(normalizeIssuerEvent({ ...b, ts: '2026-12-10T12:00:01Z' }, opts).event.ts).toBe('2026-12-10T12:00:01.000Z');
  });
  const base = () => ({ schemaVersion: 1, eventId: 'PIE-T-000001', checkoutId: 'CHK-T-000001', ts: TS, runId: 'PSIM-T', simulated: true, payer: 'ACC-ONE', decision: 'approved', responseCode: '00', threeDS: { outcome: 'challenge_passed' }, liabilityShift: true });
  it('accepts approved / declined / not_authorized with consistent codes and liability shift', () => {
    expect(normalizeIssuerEvent(base(), opts)).toMatchObject({ ok: true, event: { accountId: 'ACC-ONE', decision: 'approved', threeDS: 'challenge_passed', liabilityShift: true } });
    expect(normalizeIssuerEvent({ ...base(), decision: 'declined', responseCode: '51', threeDS: { outcome: 'not_attempted' }, liabilityShift: false }, opts).ok).toBe(true);
    expect(normalizeIssuerEvent({ ...base(), decision: 'not_authorized', responseCode: null, threeDS: { outcome: 'abandoned' }, liabilityShift: false }, opts).ok).toBe(true);
  });
  it('rejects inconsistent issuer results', () => {
    const cases = [
      [{ responseCode: '05' }, 'response_code'], [{ decision: 'declined', responseCode: '00', threeDS: { outcome: 'not_attempted' }, liabilityShift: false }, 'response_code'],
      [{ decision: 'not_authorized', responseCode: null, threeDS: { outcome: 'frictionless' } }, 'three_ds'], [{ liabilityShift: false }, 'liability_shift'],
      [{ threeDS: { outcome: 'skipped' } }, 'three_ds'], [{ decision: 'maybe' }, 'decision'], [{ extra: 1 }, 'unknown_field'], [{ checkoutId: 'nope' }, 'checkout_id']
    ];
    for (const [over, reason] of cases) expect(normalizeIssuerEvent({ ...base(), ...over }, opts), reason).toEqual({ ok: false, reason });
  });
});
