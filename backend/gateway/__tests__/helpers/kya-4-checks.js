// backend/gateway/__tests__/helpers/kya-4-checks.js — the arithmetic of the K4 integration suite. Pure, so that kya-4-checks.test.js can try it
// without a stack. Money is whole cents.

/** How long the suite waits for writes that may still be on their way. The offline rehearsal shortens it; the real run never does. */
export const PAUSE = { settleMs: 2000, lateMs: 5000 };

const centsOf = (amount) => {
  const cents = Math.round(amount * 100);
  if (!Number.isSafeInteger(cents) || Math.abs(amount * 100 - cents) > 1e-6) throw new Error('amount_not_in_cents');
  return cents;
};
const nonZero = (totals) => Object.fromEntries(Object.entries(totals).filter(([, n]) => n !== 0).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Credits less debits per account; an account that nets to zero is left out. `loose`: for rows that are not the suite's, each rounded to cents. */
export function centsByAccount(rows, { loose = false } = {}) {
  const totals = {};
  const cents = loose ? (amount) => Math.round((Number(amount) || 0) * 100) : centsOf;
  for (const r of rows) totals[r.accountType] = (totals[r.accountType] ?? 0) + (r.entryType === 'CREDIT' ? 1 : -1) * cents(r.amount);
  return nonZero(totals);
}
export function sumTotals(...all) {
  const totals = {};
  for (const t of all) for (const [account, cents] of Object.entries(t)) totals[account] = (totals[account] ?? 0) + cents;
  return nonZero(totals);
}
/** The entry groups that are not exactly one debit and one credit of the same amount. */
export function pairProblems(rows) {
  return [...Map.groupBy(rows, r => r.ledgerEntryGroup)].filter(([, legs]) => legs.length !== 2 || new Set(legs.map(l => l.entryType)).size !== 2 || centsOf(legs[0].amount) !== centsOf(legs[1].amount)).map(([group]) => group);
}
/** What the stored liability cases say was taken from reserves and given back, earlier recoveries included. */
export function moneyOfCases(cases) {
  let taken = 0; let givenBack = 0;
  for (const { recovery: r } of cases) {
    if (!r) continue;
    for (const e of r.earlier ?? []) if (e.outcome === 'reversed') { taken += e.amountCents; givenBack += e.amountCents; }
    if (r.status === 'posted') taken += r.amountCents;
    if (r.status === 'posted' && r.reversal?.status === 'posted') givenBack += r.amountCents;
  }
  return { taken, givenBack };
}
