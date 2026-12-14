// backend/services/ato/campaigns/hash-key.js
/** The infrastructure hash secret (plan ATO-4 ruling 13, amendment C-F-S1): ATO_INFRA_HASH_KEY, REQUIRED, at least 32
 *  bytes (UTF-8, trimmed: the one rule in infra-hash.js). There is NO derivation from SAFETY_ADMIN_TOKEN or any other secret (rotating an auth secret must never
 *  silently re-key campaign data). Missing or short -> { secret: null, reason: 'infra_key_missing' } and campaign
 *  detection stays OFF (ingestion is unaffected). The key is never logged or echoed. */
import { infraSecretBytes, INFRA_SECRET_MIN_BYTES } from '../../../agents/core/account-security/infra-hash.js';

export const INFRA_KEY_MISSING = 'infra_key_missing';

export function resolveInfraSecret(env = process.env) {
  const explicit = env.ATO_INFRA_HASH_KEY;
  if (explicit === undefined || explicit === null || explicit === '') return { secret: null, source: 'missing', reason: INFRA_KEY_MISSING };
  // the same rule as createInfraHasher (trimmed >= 32 UTF-8 bytes), so a resolved secret never fails at hasher creation
  if (infraSecretBytes(String(explicit)) < INFRA_SECRET_MIN_BYTES) return { secret: null, source: 'invalid', reason: INFRA_KEY_MISSING };
  return { secret: Buffer.from(String(explicit), 'utf8'), source: 'explicit', reason: null };
}
