// backend/agents/core/account-security/infra-hash.js
/** Keyed infrastructure hashes (plan ATO-4 ruling 13): `<kind>:<first 24 hex of HMAC-SHA256(secret, "<kind>:<value>")>`.
 *  Plain hashes of IPv4 addresses or short tokens are reversible by enumeration; an HMAC under a secret kept outside the
 *  stores is not. Counters, the graph and stored campaigns hold only these keys. Domain-neutral; defined once (F5).
 *  The secret is required (>= 32 bytes) and there is NO fallback to any other secret (ATO-4 amendment C-F-S1). */
import { createHmac } from 'crypto';

export const INFRA_KINDS = Object.freeze(['ip', 'asn', 'device', 'bank', 'account']);
export const INFRA_KEY_RE = /^(ip|asn|device|bank|account):[0-9a-f]{24}$/;

/** The one secret-length rule (final fix minor 1), shared by createInfraHasher and the env resolver: at least 32 BYTES;
 *  for a string, UTF-8 bytes after trimming (a padded short secret is short); a Buffer counts all its bytes. */
export const INFRA_SECRET_MIN_BYTES = 32;
export const infraSecretBytes = (secret) => (Buffer.isBuffer(secret) ? secret.length : Buffer.byteLength(String(secret ?? '').trim(), 'utf8'));

export function createInfraHasher(secret) {
  const s = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret ?? ''), 'utf8');
  if (infraSecretBytes(secret) < INFRA_SECRET_MIN_BYTES) throw Object.assign(new Error('infra_secret_short: the infrastructure hash secret needs at least 32 bytes'), { code: 'infra_secret_short' });
  // Non-reversible id of the key in use (status and campaign rows show it; never the key itself).
  const keyId = createHmac('sha256', s).update('key-id').digest('hex').slice(0, 8);
  return {
    keyId,
    key(kind, value) {
      if (!INFRA_KINDS.includes(kind)) throw Object.assign(new Error(`infra_kind_unknown: ${String(kind).slice(0, 16)}`), { code: 'infra_kind_unknown' });
      if (value === null || value === undefined || value === '') return null;
      return `${kind}:${createHmac('sha256', s).update(`${kind}:${value}`).digest('hex').slice(0, 24)}`;
    }
  };
}
