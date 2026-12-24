// backend/agents/core/agent-identity/key-status.js
/** Key lifecycle rules (spec §5, plan K1 ruling 6). Validity and rotation are judged at the request's `created` time; a
 *  revocation is immediate (judged at verification time, whatever `created` says: a stolen key can backdate `created`
 *  inside the 60 s window). Returns [] when the key may sign, else exactly one code. */
export const KEY_STATUSES = Object.freeze(['pending', 'active', 'rotated', 'revoked']);
export const KEY_ROLES = Object.freeze(['agent', 'operator_root']);

export function keyStatusCodes(key, at) {
  const createdMs = at?.createdMs;
  if (!key) return ['unknown_key'];
  if (key.status === 'revoked') return ['key_revoked'];
  if (key.status !== 'active' && key.status !== 'rotated') return ['key_not_active'];
  const from = Date.parse(key.validFrom);
  const to = Date.parse(key.validTo);
  if (![from, to, createdMs].every(Number.isFinite)) return ['key_not_active'];
  // created has whole-second precision: a key registered at 12:00:00.400 signs requests created at 12:00:00
  if (createdMs < Math.floor(from / 1000) * 1000) return ['key_not_yet_valid'];
  if (createdMs >= to) return ['key_expired'];
  if (key.status === 'rotated') {
    const until = Date.parse(key.overlapUntil);
    if (!Number.isFinite(until) || createdMs >= until) return ['key_rotated_out'];
  }
  return [];
}
