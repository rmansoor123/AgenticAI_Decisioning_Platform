// backend/services/payments/hash-key.js — the one PAYMENTS_HASH_KEY rule (plan P1 ruling 4): exactly 64 hex characters
// after trimming; missing -> hash_key_missing, malformed -> hash_key_invalid; NO fallback to any other secret. The result
// carries the secret for the caller to pass on; it must never be logged or put in a status body (only keyId is).
import { HASH_SECRET_RE, createKeyedHasher } from '../../agents/core/payment-risk/hashing.js';

export function resolvePaymentsHashKey(env = process.env) {
  const raw = env?.PAYMENTS_HASH_KEY;
  if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: false, reason: 'hash_key_missing' };
  const secret = String(raw).trim();
  if (!HASH_SECRET_RE.test(secret)) return { ok: false, reason: 'hash_key_invalid' };
  return { ok: true, secret, keyId: createKeyedHasher(secret).keyId };
}
