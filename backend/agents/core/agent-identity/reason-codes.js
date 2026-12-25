// backend/agents/core/agent-identity/reason-codes.js
/** The trust result and its reason codes (spec §5, plan K1 ruling 7). Deterministic, codes only, no LLM:
 *   invalid    — any cryptographic, replay, key-status or mandate failure;
 *   unverified — no signature, unknown key, standing not active, dependency unavailable;
 *   verified   — every check passed (info codes may accompany it).
 *  A code outside this catalogue is a programming error (trustResultOf throws), so no new code can silently pass. */
export const TRUST_RESULTS = Object.freeze(['verified', 'unverified', 'invalid']);
export const REASON_CODE_RE = /^[a-z][a-z0-9_]{1,47}$/;

export const INVALID_CODES = Object.freeze([
  // structure and smuggling
  'header_duplicated', 'header_invalid', 'multiple_signatures', 'signature_input_malformed', 'signature_malformed',
  'signature_label_mismatch', 'components_invalid', 'signature_params_missing', 'signature_params_unknown',
  'signature_params_duplicate', 'alg_unsupported', 'nonce_invalid', 'keyid_invalid', 'target_uri_invalid',
  'content_digest_missing', 'content_digest_mismatch', 'content_digest_unsupported', 'content_digest_unexpected',
  'body_invalid', 'signature_agent_mismatch',
  // window
  'created_in_future', 'created_too_old', 'expires_invalid', 'expires_too_far', 'signature_expired',
  // keys and signature
  'signature_invalid', 'keyid_mismatch', 'key_revoked', 'key_expired', 'key_not_yet_valid', 'key_rotated_out',
  'key_role_mismatch', 'key_in_use', 'replay', 'operator_mismatch', 'agent_mismatch', 'key_not_found',
  // mandates and principal statements
  'mandate_invalid', 'mandate_not_found', 'mandate_revoked', 'mandate_expired', 'mandate_not_yet_valid',
  'mandate_agent_mismatch', 'currency_mismatch', 'over_per_purchase_cap', 'cumulative_cap_exceeded',
  'counterparty_out_of_scope', 'category_out_of_scope', 'idempotency_conflict', 'reservations_full',
  'credential_not_found', 'credential_revoked', 'principal_signature_invalid', 'statement_invalid',
  'statement_window', 'statement_replay'
]);
export const UNVERIFIED_CODES = Object.freeze([
  'signature_missing', 'unknown_key', 'key_not_active', 'agent_not_active', 'operator_not_active', 'operator_suspended',
  'operator_restricted_route', 'replay_check_unavailable', 'dependency_unavailable', 'application_rate_limited', 'applications_full'
]);
export const INFO_CODES = Object.freeze([
  'operator_pending', 'operator_exists', 'agent_exists', 'key_exists', 'key_registered', 'key_rotated', 'key_revoked_now',
  'agent_registered', 'mandate_exists', 'mandate_created', 'mandate_revoked_now', 'mandate_already_revoked',
  'reservation_ok', 'reservation_existing', 'operator_restricted', 'browse_recorded'
]);

const CLASS = new Map([
  ...INVALID_CODES.map(c => [c, 'invalid']), ...UNVERIFIED_CODES.map(c => [c, 'unverified']), ...INFO_CODES.map(c => [c, 'info'])
]);
export const classOf = (code) => CLASS.get(code) ?? null;
export const isKnownCode = (code) => CLASS.has(code);

/** invalid beats unverified beats verified. An empty list is verified (the caller adds codes for everything it checked). */
export function trustResultOf(codes) {
  if (!Array.isArray(codes)) throw Object.assign(new Error('codes_not_array'), { code: 'codes_not_array' });
  const classes = new Set();
  for (const c of codes) {   // every code is checked, also after an invalid one
    const k = CLASS.get(c);
    if (!k) throw Object.assign(new Error(`reason_code_unknown:${String(c).slice(0, 48)}`), { code: 'reason_code_unknown' });
    classes.add(k);
  }
  if (classes.has('invalid')) return 'invalid';
  return classes.has('unverified') ? 'unverified' : 'verified';
}
/** Sorted, de-duplicated codes (one stored form). */
export const normalizeCodes = (codes) => [...new Set(codes)].sort();
