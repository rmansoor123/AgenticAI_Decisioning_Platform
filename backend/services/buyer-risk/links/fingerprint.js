// backend/services/buyer-risk/links/fingerprint.js — keyed fingerprints of what a buyer account used (buyer risk B3a). Same key rule and
// digit-free alphabet as Payments, own prefix and own purpose: a fingerprint equals neither one of a seller nor a hash of Payments.
import { createHmac } from 'crypto';
import { createKeyedHasher, HASH_BODY_RE_SOURCE, HASH_SECRET_RE, toLetters } from '../../../agents/core/payment-risk/hashing.js';

const PREFIX = 'blk_';
/** Raise it when the way values are normalised changes: everything recorded before then counts as not read. */
const VERSION = 'v1';
export const FINGERPRINT_RE = new RegExp(`^${PREFIX}${HASH_BODY_RE_SOURCE}$`);

/** Which key and version a fingerprint was made with; null without a usable key. Says nothing about the key itself. */
export const keyIdOf = (key) => (typeof key === 'string' && HASH_SECRET_RE.test(key) ? `${VERSION}:${createKeyedHasher(key).keyId}` : null);

export const fingerprintOf = (kind, value, key) => PREFIX + toLetters(createHmac('sha256', Buffer.from(key, 'hex')).update(`buyer-link:${VERSION}:${kind}:${value}`).digest('hex').slice(0, 32));
