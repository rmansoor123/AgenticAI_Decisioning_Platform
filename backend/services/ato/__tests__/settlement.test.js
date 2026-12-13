// Plan ATO-3 ruling 6: payout classification against the real model (PAYOUT_REQUESTED auth events + ato_payout_holds).
import { describe, it, expect } from 'vitest';
import { classifyPayouts, payoutsUnderBank, RECOVERY_CONFIG, validateRecoveryConfig } from '../settlement.js';

const DAY = 86400000;
const at = '2026-12-13T12:00:00.000Z';
const ts = (h) => new Date(Date.parse(at) - h * 3600e3).toISOString();
const holds = (entries) => new Map(entries);

describe('classifyPayouts', () => {
  it('held / settled / pending / blocked', () => {
    const payouts = [
      { eventId: 'P-held', amount: 100, ts: ts(1) },
      { eventId: 'P-old', amount: 200, ts: ts(30) },
      { eventId: 'P-new', amount: 300, ts: ts(2) },
      { eventId: 'P-blocked', amount: 400, ts: ts(40), blocked: 'account_recovering' },
      { eventId: 'P-expired', amount: 500, ts: ts(100) }
    ];
    const byEvent = holds([
      ['P-held', [{ status: 'HELD' }]],
      ['P-expired', [{ status: 'EXPIRED', releasedAt: ts(10) }]]   // released 10 h ago: settles 24 h later -> pending
    ]);
    const out = Object.fromEntries(classifyPayouts({ payouts, holdsByEvent: byEvent, atIso: at, settlementDelayMs: DAY }).map(p => [p.eventId, p.status]));
    expect(out).toEqual({ 'P-held': 'held', 'P-old': 'settled', 'P-new': 'pending', 'P-blocked': 'blocked', 'P-expired': 'pending' });
    const zero = classifyPayouts({ payouts: [{ eventId: 'P-now', amount: 1, ts: at }], holdsByEvent: new Map(), atIso: at, settlementDelayMs: 0 });
    expect(zero[0]).toMatchObject({ status: 'settled', settledAt: at });
  });

  it('payoutsUnderBank: from the bank change up to the next bank change (or the window end)', () => {
    const banks = [{ entryId: 'B1', ts: ts(10) }, { entryId: 'B2', ts: ts(5) }];
    const classified = [{ eventId: 'A', ts: ts(11) }, { eventId: 'B', ts: ts(9) }, { eventId: 'C', ts: ts(4) }];
    expect(payoutsUnderBank(banks[0], banks, classified, at).map(p => p.eventId)).toEqual(['B']);
    expect(payoutsUnderBank(banks[1], banks, classified, at).map(p => p.eventId)).toEqual(['C']);
  });

  it('I2: a payout is attributed to the bank on file at its SETTLEMENT time, not its request time', () => {
    // request at t0, bank change at t0 + 1 h, settled at t0 + 24 h: the money went to the changed bank
    const t0 = ts(48);
    const change = { entryId: 'B-ATK', ts: new Date(Date.parse(t0) + 3600e3).toISOString() };
    const [p] = classifyPayouts({ payouts: [{ eventId: 'P-before-change', amount: 700, ts: t0 }], holdsByEvent: new Map(), atIso: at, settlementDelayMs: DAY });
    expect(p).toMatchObject({ status: 'settled', settledAt: new Date(Date.parse(t0) + DAY).toISOString(), attributeAt: new Date(Date.parse(t0) + DAY).toISOString() });
    expect(payoutsUnderBank(change, [change], [p], at).map(x => x.eventId)).toEqual(['P-before-change']);
    // requested under B1 but settling after a later change B2: it belongs to B2, not B1
    const b1 = { entryId: 'B1', ts: ts(40) };
    const b2 = { entryId: 'B2', ts: ts(30) };
    const [q] = classifyPayouts({ payouts: [{ eventId: 'P-under-b1', amount: 1, ts: ts(39) }], holdsByEvent: new Map(), atIso: at, settlementDelayMs: DAY });
    expect(payoutsUnderBank(b1, [b1, b2], [q], at)).toEqual([]);
    expect(payoutsUnderBank(b2, [b1, b2], [q], at).map(x => x.eventId)).toEqual(['P-under-b1']);
  });

  it('I2: a pending or held payout settles no earlier than now, so it belongs to the bank on file now (the latest change)', () => {
    const b1 = { entryId: 'B1', ts: ts(10) };
    const b2 = { entryId: 'B2', ts: ts(5) };
    const out = classifyPayouts({ payouts: [{ eventId: 'P-pending', amount: 1, ts: ts(12) }, { eventId: 'P-held', amount: 1, ts: ts(40) }], holdsByEvent: new Map([['P-held', [{ status: 'HELD' }]]]), atIso: at, settlementDelayMs: DAY });
    expect(out.map(p => [p.eventId, p.status, p.attributeAt >= at])).toEqual([['P-pending', 'pending', true], ['P-held', 'held', true]]);
    expect(payoutsUnderBank(b1, [b1, b2], out, at)).toEqual([]);
    expect(payoutsUnderBank(b2, [b1, b2], out, at).map(p => p.eventId)).toEqual(['P-pending', 'P-held']);
    const [blocked] = classifyPayouts({ payouts: [{ eventId: 'P-blk', amount: 1, ts: ts(4), blocked: 'account_recovering' }], holdsByEvent: new Map(), atIso: at, settlementDelayMs: DAY });
    expect(payoutsUnderBank(b2, [b1, b2], [blocked], at)).toEqual([]);   // never paid: no bank
  });

  it('the recovery config is versioned and validated', () => {
    expect(RECOVERY_CONFIG).toMatchObject({ version: 'ato-recovery-v1', settlementDelayMs: DAY, watchDays: 14, maxReverifyAttempts: 5 });
    expect(Object.isFrozen(RECOVERY_CONFIG)).toBe(true);
    expect(() => validateRecoveryConfig({ ...RECOVERY_CONFIG, watchDays: 0 })).toThrow(/watchDays/);
  });

  it('exact boundaries: settles at precisely the delay, pending one ms before; HELD beats older releases', () => {
    const run = (payout, hs) => classifyPayouts({ payouts: [{ eventId: 'E', amount: 1, ...payout }], holdsByEvent: new Map(hs ? [['E', hs]] : []), atIso: at, settlementDelayMs: DAY })[0];
    expect(run({ ts: ts(24) })).toMatchObject({ status: 'settled', settledAt: at });
    expect(run({ ts: new Date(Date.parse(ts(24)) + 1).toISOString() })).toMatchObject({ status: 'pending', settledAt: null });
    expect(run({ ts: ts(100) }, [{ status: 'RELEASED', releasedAt: ts(24) }])).toMatchObject({ status: 'settled', settledAt: at });
    expect(run({ ts: ts(100) }, [{ status: 'RELEASED', releasedAt: new Date(Date.parse(ts(24)) + 1).toISOString() }])).toMatchObject({ status: 'pending' });
    expect(run({ ts: ts(100) }, [{ status: 'RELEASED', releasedAt: ts(50) }, { status: 'HELD' }, { status: 'EXPIRED', releasedAt: ts(60) }])).toMatchObject({ status: 'held', settledAt: null });
  });
});
