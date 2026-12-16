// backend/services/payments/mask.js — every admin view goes through these (R8). Open views carry no ids at all.
import { BUYER_ID_RE } from './constants.js';

export const maskBuyerId = (id) => { const s = String(id ?? ''); return BUYER_ID_RE.test(s) ? `BYR-…${s.slice(-4)}` : null; };
export const maskLast4 = (last4) => (/^\d{4}$/.test(String(last4 ?? '')) ? `•••• ${last4}` : '••••');
