// Plan P3 Task 2: the payments.disputes wire format is strict (exact keys, PAN guard first, canonical instants, a
// positive whole-cent amount, a known reason code, a bounded response window on the event's own day length).
import { describe, it, expect } from 'vitest';
import { normalizeDisputeEvent, NETWORKS, DISPUTE_EVENT_KEYS } from '../dispute-event.js';
import { withCheckDigit } from './helpers/luhn.js';

const PAN = withCheckDigit('4' + '1'.repeat(14));   // Luhn-valid, built at runtime: no PAN literal in the file

const known = (n, c) => n === 'visa' && ['10.4', '13.1'].includes(c);
const ev = (over = {}) => ({
  schemaVersion: 1, eventId: 'PDE-TEST-000001', disputeRef: 'PDR-TEST-000001', checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', simulated: true,
  network: 'visa', reasonCode: '10.4', amount: { value: 49.99, currency: 'USD' }, openedAt: '2026-12-20T12:00:00.000Z', dueAt: '2026-12-20T12:20:00.000Z', dayMs: 60000, ...over
});
const norm = (v) => normalizeDisputeEvent(v, { isKnownReason: known });

describe('normalizeDisputeEvent', () => {
  it('normalizes a valid event (cents computed, instants canonical)', () => {
    expect(norm(ev({ openedAt: '2026-12-20T12:00:00Z' }))).toEqual({ ok: true, event: {
      eventId: 'PDE-TEST-000001', disputeRef: 'PDR-TEST-000001', checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', simulated: true,
      network: 'visa', reasonCode: '10.4', amount: 49.99, amountCents: 4999, currency: 'USD',
      openedAt: '2026-12-20T12:00:00.000Z', dueAt: '2026-12-20T12:20:00.000Z', dayMs: 60000
    } });
    expect(NETWORKS).toEqual(['visa', 'mastercard', 'amex', 'jcb']);
    expect(DISPUTE_EVENT_KEYS).toHaveLength(12);
  });
  it.each([
    ['not an object', 'x', 'not_an_object'],
    ['PAN-like value anywhere', ev({ disputeRef: `PDR-${PAN}` }), 'pan_like_value'],
    ['unknown key', ev({ buyerId: 'BYR-AAAA' }), 'unknown_field'],
    ['missing key', (() => { const e = ev(); delete e.dayMs; return e; })(), 'unknown_field'],
    ['schema version', ev({ schemaVersion: 2 }), 'schema_version'],
    ['not simulated', ev({ simulated: false }), 'not_simulated'],
    ['run id', ev({ runId: 'bad run' }), 'run_id'],
    ['event id', ev({ eventId: 'XYZ-1' }), 'event_id'],
    ['dispute ref', ev({ disputeRef: 'REF-1' }), 'dispute_ref'],
    ['checkout id', ev({ checkoutId: 'ORDER-1' }), 'checkout_id'],
    ['network', ev({ network: 'diners' }), 'network'],
    ['reason code', ev({ reasonCode: '99.9' }), 'reason_code'],
    ['negative amount', ev({ amount: { value: -5, currency: 'USD' } }), 'amount'],
    ['zero amount', ev({ amount: { value: 0, currency: 'USD' } }), 'amount'],
    ['fraction of a cent', ev({ amount: { value: 10.005, currency: 'USD' } }), 'amount'],
    ['over the maximum', ev({ amount: { value: 50000.01, currency: 'USD' } }), 'amount'],
    ['currency', ev({ amount: { value: 5, currency: 'EUR' } }), 'amount'],
    ['amount extra key', ev({ amount: { value: 5, currency: 'USD', fx: 1 } }), 'amount'],
    ['opened at', ev({ openedAt: '2026-02-31T00:00:00.000Z' }), 'opened_at'],
    ['due at', ev({ dueAt: 'soon' }), 'due_at'],
    ['day length', ev({ dayMs: 50 }), 'day_ms'],
    ['due before open', ev({ dueAt: '2026-12-20T11:00:00.000Z' }), 'due_before_open'],
    ['window longer than 60 simulated days', ev({ dueAt: '2026-12-20T13:01:00.000Z' }), 'window_too_long']
  ])('rejects %s', (_n, value, reason) => {
    expect(norm(value)).toEqual({ ok: false, reason });
  });
  it('requires the reason predicate (a caller bug fails loudly)', () => {
    expect(() => normalizeDisputeEvent(ev(), {})).toThrow(/isKnownReason/);
  });
});
