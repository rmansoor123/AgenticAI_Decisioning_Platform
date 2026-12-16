// backend/agents/core/payment-risk/hashing.js
/** Keyed hashes for card fingerprints, addresses, devices and IPs (plan P1 rulings 3, 4). HMAC-SHA256 under a 64-hex
 *  secret, truncated to 128 bits and written in a DIGIT-FREE alphabet (hex nibble 0-f -> letters a-p), so no stored or
 *  emitted identifier can ever contain a card-number-shaped digit run. A plain hash of an IP or a short value is
 *  reversible by enumeration; a keyed one is not. The secret is required: there is no fallback. Domain-neutral; defined
 *  once (F5). */
import { createHmac } from 'crypto';

export const HASH_KINDS = Object.freeze({ card: 'cfp_', address: 'adr_', device: 'dvk_', ip: 'ipk_' });
export const HASH_SECRET_RE = /^[0-9a-fA-F]{64}$/;
/** The digit-free body shared by every keyed-hash format; other modules derive their regexes from it (A4). */
export const HASH_BODY_RE_SOURCE = '[a-p]{32}';
export const KEYED_HASH_RE = new RegExp(`^(${Object.values(HASH_KINDS).map(p => p.slice(0, -1)).join('|')})_${HASH_BODY_RE_SOURCE}$`);
const LETTERS = 'abcdefghijklmnop';

/** The full anchored regex for one kind of keyed hash, e.g. hashRe('card') -> /^cfp_[a-p]{32}$/. */
export function hashRe(kind) {
  const prefix = HASH_KINDS[kind];
  if (!prefix) throw Object.assign(new Error('hash_kind_unknown'), { code: 'hash_kind_unknown' });
  return new RegExp(`^${prefix}${HASH_BODY_RE_SOURCE}$`);
}

export const toLetters = (hex) => String(hex).toLowerCase().replace(/[0-9a-f]/g, (c) => LETTERS[parseInt(c, 16)]);

export function createKeyedHasher(secretHex) {
  const s = String(secretHex ?? '').trim();
  if (!HASH_SECRET_RE.test(s)) throw Object.assign(new Error('hash_key_invalid: a 64-hex secret is required'), { code: 'hash_key_invalid' });
  const key = Buffer.from(s, 'hex');
  const keyId = createHmac('sha256', key).update('key-id').digest('hex').slice(0, 8);
  return Object.freeze({
    keyId,
    hash(kind, value) {
      const prefix = HASH_KINDS[kind];
      if (!prefix) throw Object.assign(new Error('hash_kind_unknown'), { code: 'hash_kind_unknown' });
      if (value === null || value === undefined || value === '') return null;
      return prefix + toLetters(createHmac('sha256', key).update(`${kind}:${value}`).digest('hex').slice(0, 32));
    }
  });
}

/** The one address normalisation (the hash input): Unicode-folded, lower case, single spaces, trimmed. */
export const normalizeAddress = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
