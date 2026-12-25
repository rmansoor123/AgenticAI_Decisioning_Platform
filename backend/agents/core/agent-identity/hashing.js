// backend/agents/core/agent-identity/hashing.js
/** Keyed hashes for identity values (plan K1 ruling 15, R8): HMAC-SHA256 under a 64-hex secret, truncated to 128 bits and
 *  written in the digit-free alphabet a-p. A plain hash of a principal id, a nonce or an IP is reversible by enumeration; a
 *  keyed one is not. The secret is required: there is no fallback. Domain-neutral; defined once. */
import { createHmac } from 'crypto';

export const HASH_SECRET_RE = /^[0-9a-fA-F]{64}$/;
export const HASH_KINDS = Object.freeze({
  principal: 'kpr_', legal_name: 'kln_', registry: 'krg_', domain: 'kdm_', nonce: 'knc_', ip: 'kip_', key: 'kkh_',
  instrument: 'kin_', device: 'kdv_', destination: 'kds_', issuer_range: 'kir_', promo: 'kpm_', counterparty: 'kcp_', reserve: 'krv_'
});
export const HASH_BODY_RE_SOURCE = '[a-p]{32}';
export const KEYED_HASH_RE = new RegExp(`^(${Object.values(HASH_KINDS).map(p => p.slice(0, -1)).join('|')})_${HASH_BODY_RE_SOURCE}$`);
const lower = (hex) => String(hex).replace(/[0-9a-f]/g, (c) => 'abcdefghijklmnop'[parseInt(c, 16)]);

export function createKeyedHasher(secretHex) {
  const s = String(secretHex ?? '').trim();
  if (!HASH_SECRET_RE.test(s)) throw Object.assign(new Error('hash_key_invalid'), { code: 'hash_key_invalid' });
  const key = Buffer.from(s, 'hex');
  const keyId = createHmac('sha256', key).update('key-id').digest('hex').slice(0, 8);
  return Object.freeze({
    keyId,
    hash(kind, value) {
      if (!Object.hasOwn(HASH_KINDS, kind)) throw Object.assign(new Error('hash_kind_unknown'), { code: 'hash_kind_unknown' });
      if (value === null || value === undefined || value === '') return null;
      if (typeof value !== 'string') throw Object.assign(new Error('hash_value_invalid'), { code: 'hash_value_invalid' });   // coercing would merge distinct values
      return HASH_KINDS[kind] + lower(createHmac('sha256', key).update(`kya:v1:${kind}:${value}`).digest('hex').slice(0, 32));
    }
  });
}
