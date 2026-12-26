// backend/services/seller-risk/verification/bank-number.js — the stated US bank account as plain digits (seller verification Task 1). It is
// read by the rules of the fingerprints (links/kinds.js): labels and signs go, a masked, shortened or test number is none. Pure.
import { detailsOf } from '../links/kinds.js';

const US_ACCOUNT = /^US\|(\d{9})\|(\d{6,17})$/;

/** @returns {{ routing: string, account: string } | null} null: nothing that an account could be compared with, so a check is of no use */
export function usAccountOf(stated) {
  const details = detailsOf({ routingNumber: stated?.routingNumber, accountNumber: stated?.accountNumber, country: 'US' });
  const [, routing, account] = US_ACCOUNT.exec(details.find(d => d.kind === 'bankAccount')?.value) ?? [];
  return routing ? { routing, account } : null;
}
