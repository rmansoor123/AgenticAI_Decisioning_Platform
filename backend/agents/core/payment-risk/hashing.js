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

/** Keyed infrastructure keys for counters, the graph and campaigns (plan P4 ruling 11): `pi<k>_` + 24 letters a-p. Distinct
 *  from every stored hash prefix (HASH_KINDS), digit-free, defined once (F5). */
export const INFRA_PREFIXES = Object.freeze({ account: 'pia_', card: 'pic_', device: 'pid_', ip: 'pii_', bin: 'pib_', shipping: 'pis_' });
export const INFRA_KINDS = Object.freeze(Object.keys(INFRA_PREFIXES));
export const INFRA_BODY_RE_SOURCE = '[a-p]{24}';
export const INFRA_KEY_RE = new RegExp(`^(${Object.values(INFRA_PREFIXES).map(p => p.slice(0, -1)).join('|')})_${INFRA_BODY_RE_SOURCE}$`);
const KIND_OF_PREFIX = Object.freeze(Object.fromEntries(Object.entries(INFRA_PREFIXES).map(([k, p]) => [p, k])));
export const infraKindOf = (key) => (typeof key === 'string' && INFRA_KEY_RE.test(key) ? KIND_OF_PREFIX[key.slice(0, 4)] : null);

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
    },
    /** Plan P4 ruling 11: keyed infrastructure key from a STORED value (account id, cardFingerprint, deviceKey, ipKey, bin,
     *  shippingHash); its own HMAC namespace, so it never equals or reveals the stored hash. */
    infraKey(kind, value) {
      const prefix = INFRA_PREFIXES[kind];
      if (!prefix) throw Object.assign(new Error('infra_kind_unknown'), { code: 'infra_kind_unknown' });
      if (value === null || value === undefined || value === '') return null;
      return prefix + toLetters(createHmac('sha256', key).update(`pay-infra:v1:${kind}:${value}`).digest('hex').slice(0, 24));
    }
  });
}

/** The one address normalisation (the hash input): Unicode-folded, lower case, single spaces, trimmed. */
export const normalizeAddress = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
