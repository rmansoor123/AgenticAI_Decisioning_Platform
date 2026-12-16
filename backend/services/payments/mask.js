// backend/services/payments/mask.js — every admin view goes through these (R8). Open views carry no ids at all.
import { BUYER_ID_RE } from './constants.js';

/** Keeps the prefix and the last four characters; a body of 6 or fewer characters reveals only the last two, so the whole id is never shown. */
export const maskBuyerId = (id) => {
  const s = String(id ?? '');
  if (!BUYER_ID_RE.test(s)) return null;
  const body = s.slice(4);
  return `BYR-…${body.slice(body.length <= 6 ? -2 : -4)}`;
};
export const maskLast4 = (last4) => (/^\d{4}$/.test(String(last4 ?? '')) ? `•••• ${last4}` : '••••');
