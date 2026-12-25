// The arithmetic of kya-4.integration.js, tried without a stack: a leg that is missing, doubled or of another amount is found, and cents stay whole.
import { describe, it, expect } from 'vitest';
import { centsByAccount, pairProblems, moneyOfCases, sumTotals } from './helpers/kya-4-checks.js';

const leg = (group, entryType, accountType, amount) => ({ entryId: `${group}-${entryType[0]}`, ledgerEntryGroup: group, entryType, accountType, amount });
const pair = (group, debit, credit, amount) => [leg(group, 'DEBIT', debit, amount), leg(group, 'CREDIT', credit, amount)];

describe('ledger arithmetic of the K4 integration suite', () => {
  it('sums credits less debits in whole cents, whatever the floats do', () => {
    const rows = [...pair('A', 'SETTLEMENT', 'OPERATOR_RESERVE', 0.1), ...pair('B', 'SETTLEMENT', 'OPERATOR_RESERVE', 0.2), ...pair('C', 'OPERATOR_RESERVE', 'FRAUD_LOSS', 79.19)];
    expect(centsByAccount(rows)).toEqual({ FRAUD_LOSS: 7919, OPERATOR_RESERVE: 30 - 7919, SETTLEMENT: -30 });
    expect(centsByAccount([])).toEqual({});
  });
  it('an amount that is no whole number of cents is refused, not rounded', () => {
    expect(() => centsByAccount([leg('A', 'DEBIT', 'SUSPENSE', 1.005)])).toThrow('amount_not_in_cents');
    // rows of others in a shared ledger are only compared with themselves: each is rounded the same way before and after
    expect(centsByAccount([leg('A', 'DEBIT', 'SUSPENSE', 33.333), leg('A', 'CREDIT', 'SUSPENSE', null)], { loose: true })).toEqual({ SUSPENSE: -3333 });
  });
  it('finds a missing, a doubled and an unequal leg, and nothing in a sound ledger', () => {
    expect(pairProblems([...pair('A', 'X', 'Y', 1), ...pair('B', 'X', 'Y', 2)])).toEqual([]);
    expect(pairProblems(pair('A', 'X', 'Y', 1).slice(0, 1))).toEqual(['A']);
    expect(pairProblems([...pair('A', 'X', 'Y', 1), leg('A', 'DEBIT', 'X', 1)])).toEqual(['A']);
    expect(pairProblems([leg('A', 'DEBIT', 'X', 1), leg('A', 'CREDIT', 'Y', 2)])).toEqual(['A']);
    expect(pairProblems([leg('A', 'DEBIT', 'X', 1), leg('A', 'DEBIT', 'Y', 1)])).toEqual(['A']);
  });
  it('what the cases say was taken and given back: earlier recoveries count, abandoned and unposted ones do not', () => {
    const cases = [
      { recovery: null },
      { recovery: { status: 'posted', amountCents: 500, reversal: null, earlier: [{ amountCents: 500, outcome: 'reversed' }, { amountCents: 900, outcome: 'abandoned' }] } },
      { recovery: { status: 'posted', amountCents: 70, reversal: { status: 'posted' }, earlier: [] } },
      { recovery: { status: 'posted', amountCents: 8, reversal: { status: 'pending' }, earlier: [] } },
      { recovery: { status: 'pending', amountCents: 4000, reversal: null, earlier: [] } }
    ];
    expect(moneyOfCases(cases)).toEqual({ taken: 1078, givenBack: 570 });
  });
  it('adds account totals and leaves out what nets to zero', () => {
    expect(sumTotals({ A: 5, B: -5 }, { A: -5, C: 3 })).toEqual({ B: -5, C: 3 });
  });
});
