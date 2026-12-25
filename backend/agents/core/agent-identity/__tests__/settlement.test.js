// plan K2 Task 1 (ruling 8): a checkout's final outcome settles or releases its mandate reservation; the first one stands.
import { describe, it, expect } from 'vitest';
import { reserveSpend, settleReservation, RESERVATION_OUTCOMES } from '../mandate.js';

const freeze = (o) => { if (o && typeof o === 'object') { Object.values(o).forEach(freeze); Object.freeze(o); } return o; };
const AT = '2026-12-24T10:00:00.000Z';
const LATER = '2026-12-24T11:00:00.000Z';
const CAP = 1000;
const held = (amountCents, requestId) => ({ amountCents, counterparty: 'CP-A', category: 'home', checkoutRef: `ref-${requestId}`, requestId, at: AT });
const base = freeze({ spentCents: 900, reservations: { 'KRS-A': held(600, 'KRQ-A'), 'KRS-B': held(300, 'KRQ-B') }, cumulativeCapCents: CAP });
const settle = (state, over = {}) => settleReservation(state, { reservationId: 'KRS-A', requestId: 'KRQ-A', outcome: 'released', at: LATER, ...over });
const after = (state, over) => { const r = settle(state, over); expect(r.next).not.toBeNull(); return freeze({ ...state, ...r.next }); };
const buy = (state, over = {}) => reserveSpend(state, { reservationId: 'KRS-N', amountCents: 700, counterparty: 'CP-A', category: 'home', checkoutRef: 'ref-n', requestId: 'KRQ-N', at: LATER, ...over });
const again = { reservationId: 'KRS-A', amountCents: 600 };

describe('settling a reservation', () => {
  it('the outcomes', () => {
    expect(RESERVATION_OUTCOMES).toEqual(['settled', 'released']);
    expect(Object.isFrozen(RESERVATION_OUTCOMES)).toBe(true);
  });
  it('a release frees exactly its amount and keeps the entry, marked', () => {
    const r = settle(base);
    expect(r).toEqual({ status: 'released', next: { spentCents: 300, reservations: { 'KRS-A': { ...held(600, 'KRQ-A'), state: 'released', finalAt: LATER }, 'KRS-B': held(300, 'KRQ-B') } } });
  });
  it('settling frees nothing', () => {
    const r = settle(base, { outcome: 'settled' });
    expect(r.status).toBe('settled');
    expect(r.next.spentCents).toBe(900);
    expect(r.next.reservations['KRS-A']).toMatchObject({ state: 'settled', finalAt: LATER });
  });
  it('after a release a new purchase fits, up to the cap and not one cent more; after settling it does not', () => {
    expect(buy(base).codes).toEqual(['cumulative_cap_exceeded']);
    expect(buy(after(base))).toMatchObject({ codes: ['reservation_ok'], next: { spentCents: 1000 } });
    expect(buy(after(base), { amountCents: 701 }).codes).toEqual(['cumulative_cap_exceeded']);
    expect(buy(after(base, { outcome: 'settled' })).codes).toEqual(['cumulative_cap_exceeded']);
  });
  it('a released purchase is never confirmed again; a settled one still is', () => {
    expect(buy(after(base), again)).toEqual({ codes: ['idempotency_conflict'], next: null, reservation: null });
    expect(buy(after(base, { outcome: 'settled' }), again)).toMatchObject({ codes: ['reservation_existing'], next: null });
    expect(buy(after(base, { outcome: 'settled' }), { ...again, amountCents: 599 }).codes).toEqual(['idempotency_conflict']);
  });
  it('the first final outcome stands: the same again changes nothing, another is a conflict', () => {
    for (const [first, second] of [['settled', 'released'], ['released', 'settled']]) {
      const state = after(base, { outcome: first });
      expect(settle(state, { outcome: first, at: '2026-12-24T12:00:00.000Z' })).toEqual({ status: 'unchanged', next: null });
      expect(settle(state, { outcome: second })).toEqual({ status: 'conflict', next: null });
    }
  });
  it('only the request that made the reservation settles it', () => {
    for (const over of [{ requestId: 'KRQ-B' }, { reservationId: 'KRS-Z' }, { reservationId: 'constructor' }]) expect(settle(base, over), JSON.stringify(over)).toEqual({ status: 'not_found', next: null });
  });
  it('a total that does not reconcile is invalid', () => {
    for (const spentCents of [899, 901, undefined, NaN, '900']) expect(settle({ ...base, spentCents }), String(spentCents)).toEqual({ status: 'invalid', next: null });
    const released = after(base);
    expect(settle({ ...released, spentCents: 900 }, { reservationId: 'KRS-B', requestId: 'KRQ-B' }).status).toBe('invalid');
    for (const state of [undefined, null, {}, { spentCents: 0, reservations: [] }]) expect(settle(state).status).toBe('invalid');
  });
  it('an unknown state on any entry makes both functions refuse', () => {
    for (const state of ['pending', '', null, 0, 'constructor', ['released']]) {
      for (const id of ['KRS-A', 'KRS-B']) {
        const bad = { ...base, reservations: { ...base.reservations, [id]: { ...base.reservations[id], state } } };
        expect(settle(bad).status, `${id} ${String(state)}`).toBe('invalid');
        expect(buy(bad, { amountCents: 1 }), `${id} ${String(state)}`).toEqual({ codes: ['mandate_invalid'], next: null, reservation: null });
      }
    }
  });
  it('an unreadable request is invalid', () => {
    for (const over of [{ reservationId: '__proto__' }, { reservationId: undefined }, { reservationId: ['KRS-A'] }, { requestId: '' }, { requestId: undefined }, { outcome: 'approved' }, { outcome: undefined }, { at: 'T' }, { at: undefined }]) {
      expect(settle(base, over), JSON.stringify(over)).toEqual({ status: 'invalid', next: null });
    }
    for (const none of [undefined, null]) expect(settleReservation(base, none).status).toBe('invalid');
  });
  it('released reservations still count toward the 500 limit', () => {
    const entries = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`KRS-F${i}`, { ...held(1, `KRQ-F${i}`), ...(i > 0 ? { state: 'released', finalAt: AT } : {}) }]));
    expect(buy({ spentCents: 1, reservations: entries(500), cumulativeCapCents: CAP }, { amountCents: 1 }).codes).toEqual(['reservations_full']);
    expect(buy({ spentCents: 1, reservations: entries(499), cumulativeCapCents: CAP }, { amountCents: 1 }).codes).toEqual(['reservation_ok']);
  });
  it('the input is never mutated', () => {
    const state = structuredClone(base); const before = structuredClone(state);
    for (const outcome of RESERVATION_OUTCOMES) settle(state, { outcome });
    expect(state).toEqual(before);
  });
});
