// Plan P3 R6: the loss view splits simulated-decision amounts from deterministic ones and says so.
import { describe, it, expect } from 'vitest';
import { summarizeLosses, LOSS_DISCLOSURES } from '../disputes/loss-summary.js';

// A realised loss is a posted payments row or an ATO mirror row (posting null, ATO never posted one): fix round 1 (I2).
const l = (lossId, source, basis, cents, attribution = {}, posting = source === 'ato_funds_lost' ? null : { status: 'posted' }) => ({ lossId, source, basis, amountCents: cents, posting, attribution: { reasonCategory: null, band: null, topFactor: null, carrier: null, ...attribution } });
describe('summarizeLosses', () => {
  it('sums in cents, by source / basis / category / band / factor / carrier, splits simulated decisions, reports recoveries', () => {
    const s = summarizeLosses({
      losses: [
        l('a', 'chargeback_lost', 'simulated_issuer', 4999, { reasonCategory: 'fraud', band: 'high', topFactor: 'device_cards_h24', carrier: 'merchant' }),
        l('b', 'chargeback_lost', 'deadline_missed', 1001, { reasonCategory: 'not_received', band: 'low', carrier: 'merchant' }),
        l('c', 'write_off', 'analyst', 2000, { band: 'grey' }),
        l('d', 'ato_funds_lost', 'ato_recovery', 123450, { reasonCategory: 'account_takeover', carrier: 'platform' })
      ],
      disputes: [{ state: 'won', amountCents: 700, postings: { won: { status: 'posted', amountCents: 700 } }, outcome: { decidedBy: 'simulated_issuer' } }, { state: 'lost', amountCents: 4999 }]
    });
    expect(s.count).toBe(4);
    expect(s.totalUsd).toBe(1314.5);
    expect(s.bySource).toMatchObject({ chargeback_lost: { count: 2, usd: 60 }, write_off: { count: 1, usd: 20 }, ato_funds_lost: { count: 1, usd: 1234.5 }, refund: { count: 0, usd: 0 }, chargeback_accepted: { count: 0, usd: 0 } });
    expect(s.split).toEqual({ simulatedDecisionUsd: 49.99, deterministicUsd: 1264.51 });
    expect(s.byReasonCategory.fraud).toEqual({ count: 1, usd: 49.99 });
    expect(s.byCarrier.platform).toEqual({ count: 1, usd: 1234.5 });
    expect(s.byTopFactor).toEqual({ device_cards_h24: { count: 1, usd: 49.99 }, none: { count: 3, usd: 1264.51 } });
    expect(s.recovered).toEqual({ count: 1, usd: 7, basis: 'simulated_issuer' });
    expect(s.disclosures).toEqual(LOSS_DISCLOSURES);
    expect(LOSS_DISCLOSURES).toContain('issuer_decisions_simulated');
  });
});

describe('summarizeLosses counts only posted, balanced rows as losses (fix round 1, I2)', () => {
  it('refused, pending and imbalanced rows are reported as counts apart, never as loss amounts', () => {
    const s = summarizeLosses({
      losses: [
        l('a', 'write_off', 'analyst', 2000),
        l('r', 'write_off', 'analyst', 1000, {}, { status: 'refused', code: 'key_conflict' }),
        l('p', 'refund', 'analyst', 500, {}, { status: 'pending' }),
        l('i', 'chargeback_lost', 'simulated_issuer', 700, {}, { status: 'imbalanced' }),
        l('n', 'write_off', 'analyst', 300, {}, null),
        l('m', 'ato_funds_lost', 'ato_recovery', 900)
      ]
    });
    expect(s.count).toBe(2);
    expect(s.totalUsd).toBe(29);
    expect(s.bySource).toMatchObject({ write_off: { count: 1, usd: 20 }, refund: { count: 0, usd: 0 }, chargeback_lost: { count: 0, usd: 0 }, ato_funds_lost: { count: 1, usd: 9 } });
    expect(s.split).toEqual({ simulatedDecisionUsd: 0, deterministicUsd: 29 });
    expect(s.unposted).toEqual({ count: 4, pending: 1, refused: 1, imbalanced: 1, other: 1, recoveries: 0 });
    expect(JSON.stringify(s.unposted)).not.toMatch(/usd/i);
  });
});

describe('summarizeLosses counts only posted reversals as recoveries (final review M3)', () => {
  it('a won dispute whose reversal is pending, refused, imbalanced or missing is a count apart, never recovered dollars', () => {
    const won = (cents, won) => ({ state: 'won', amountCents: cents, postings: won ? { won } : {}, outcome: { decidedBy: 'simulated_issuer' } });
    const s = summarizeLosses({
      losses: [],
      disputes: [won(700, { status: 'posted', amountCents: 700 }), won(500, { status: 'pending' }), won(400, { status: 'refused', code: 'opened_not_posted' }), won(300, { status: 'imbalanced' }), won(200, null)]
    });
    expect(s.recovered).toEqual({ count: 1, usd: 7, basis: 'simulated_issuer' });
    expect(s.unposted).toMatchObject({ count: 0, recoveries: 4 });
  });
});
