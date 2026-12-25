// backend/services/kya/simulator/ids.js — every simulator identifier and nonce (plan K1 ruling 19). Hash-derived from the run
// id and an ordinal assigned AFTER a seeded shuffle across roles, so no emitted value encodes a role, a label or an attack.
import { createHash } from 'crypto';
import { toUpperLetters } from '../../../agents/core/agent-identity/ids.js';
import { compactTs } from '../../ato/simulator/plan-builder.js';
import { SIM_RUN_PREFIX } from '../constants.js';

/** A seed of at most 4 digits keeps the run id free of long digit runs (the PSIM precedent). */
export const MAX_SEED = 9999;
const fault = (code) => Object.assign(new Error(code), { code });
/** Hash input `kind:part:...`. A missing part would give unrelated things one id, so it throws (as services/kya/ids.js does). */
export function seedOf(kind, ...parts) {
  if (!parts.every(p => (typeof p === 'string' && p !== '') || (Number.isSafeInteger(p) && p >= 0))) throw fault('id_seed_invalid');
  return [kind, ...parts].join(':');
}
const letters = (s, n) => toUpperLetters(createHash('sha256').update(String(s)).digest('hex')).slice(0, n);
export function simRunIdFor(seed, anchorMs) {
  if (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) throw fault('seed_out_of_range');
  return `${SIM_RUN_PREFIX}${seed}_${compactTs(anchorMs)}`;
}
export const principalIdFor = (runId, ordinal) => `BYR-${letters(seedOf('principal', runId, ordinal), 10)}`;
export const agentRefFor = (runId, ordinal) => `ar_${letters(seedOf('agent', runId, ordinal), 16).toLowerCase()}`;
export const checkoutRefFor = (runId, n) => `cr_${letters(seedOf('checkout', runId, n), 16).toLowerCase()}`;
export const counterpartyFor = (ordinal) => `SLR-${letters(seedOf('counterparty', ordinal), 8)}`;
export const promoCodeFor = (runId, n) => `prm_${letters(seedOf('promo', runId, n), 16).toLowerCase()}`;
/** Names a farm or a group of lookalikes; written to kya_ground_truth only. */
export const groupIdFor = (runId, n) => `KGG-${letters(seedOf('group', runId, n), 16)}`;
export const nonceFor = (runId, n, salt = '') => createHash('sha256').update(`${seedOf('nonce', runId, n)}:${salt}`).digest().subarray(0, 18).toString('base64url');
export function stepIdFor(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw fault('id_seed_invalid');
  return `S-${String(n).padStart(6, '0')}`;
}
