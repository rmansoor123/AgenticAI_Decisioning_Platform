// backend/services/kya/hash-key.js — the one KYA_HASH_KEY rule (plan K1 R8, R14): exactly 64 hex characters after trimming;
// missing -> hash_key_missing, malformed -> hash_key_invalid; NO fallback to any other secret (not PAYMENTS_HASH_KEY, not
// ATO's). The secret is a non-enumerable property: logging, spreading or JSON-serialising the result cannot leak it.
import { HASH_SECRET_RE, createKeyedHasher } from '../../agents/core/agent-identity/hashing.js';

export function resolveKyaHashKey(env = process.env) {
  const raw = env?.KYA_HASH_KEY;
  if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: false, reason: 'hash_key_missing' };
  const secret = String(raw).trim();
  if (typeof raw !== 'string' || !HASH_SECRET_RE.test(secret)) return { ok: false, reason: 'hash_key_invalid' };
  const result = { ok: true, keyId: createKeyedHasher(secret).keyId };
  Object.defineProperty(result, 'secret', { value: secret, enumerable: false, writable: false });
  return result;
}
