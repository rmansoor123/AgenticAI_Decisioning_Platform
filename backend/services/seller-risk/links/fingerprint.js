// backend/services/seller-risk/links/fingerprint.js — keyed fingerprints of the details of a seller (plan S2 Task 1), so that sellers can
// be compared without keeping what they stated. Same key rule and digit-free alphabet as Payments (agents/core/payment-risk/hashing.js);
// createKeyedHasher only knows the fixed name spaces of Payments, so the HMAC with the prefix of this part is made here.
import { createHmac } from 'crypto';
import { HASH_BODY_RE_SOURCE, HASH_SECRET_RE, toLetters } from '../../../agents/core/payment-risk/hashing.js';
import { detailsOf } from './kinds.js';

const PREFIX = 'slk_';
export const FINGERPRINT_RE = new RegExp(`^${PREFIX}${HASH_BODY_RE_SOURCE}$`);

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {object} seller the data as stated
 * @param {{ key?: string }} options key: `secret` of resolvePaymentsHashKey (services/payments/hash-key.js)
 * @returns {{ kind: string, fingerprint: string }[] | null} sorted by kind and fingerprint; empty when the seller has no comparable
 *   detail, null when the key is missing or malformed, so that "switched off" never reads as "nothing to compare"
 */
export function fingerprintsOf(seller, options) {
  const key = options?.key;
  if (typeof key !== 'string' || !HASH_SECRET_RE.test(key)) return null;
  const secret = Buffer.from(key, 'hex');
  return detailsOf(seller)
    .map(({ kind, value }) => ({ kind, fingerprint: PREFIX + toLetters(createHmac('sha256', secret).update(`seller-link:v1:${kind}:${value}`).digest('hex').slice(0, 32)) }))
    .sort((a, b) => order(a.kind, b.kind) || order(a.fingerprint, b.fingerprint));
}
