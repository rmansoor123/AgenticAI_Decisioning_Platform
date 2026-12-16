// backend/services/payments/simulator/ids.js — every simulator identifier (plan P1 rulings 3, 13). Hash-derived parts use
// the digit-free alphabet (toLetters), so no id can contain a card-number-shaped digit run, and no id names a pattern or a
// persona (the hashed keys may; the output never does). Vault secrets and address strings are HMAC inputs, never emitted.
import { createHash } from 'crypto';
import { toLetters } from '../../../agents/core/payment-risk/hashing.js';
import { SIM_RUN_PREFIX } from '../constants.js';
import { compactTs } from './catalog.js';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
export const lettersOf = (key, n) => toLetters(sha(key)).slice(0, n);
export const runTag = (runId) => lettersOf(`run:${runId}`, 8).toUpperCase();
export const buyerIdFor = (runId, key) => `BYR-${lettersOf(`buyer:${runId}:${key}`, 10).toUpperCase()}`;
export const cardTokenFor = (runId, cardKey, holderId) => `ctok_${lettersOf(`token:${runId}:${cardKey}:${holderId}`, 24)}`;
export const deviceFingerprintFor = (runId, key) => `dfp_${lettersOf(`device:${runId}:${key}`, 24)}`;
export const vaultSecretFor = (runId, cardKey) => `vault:${runId}:${cardKey}`;
export const addressFor = (runId, key) => `address:${runId}:${key}`;
export const seq6 = (n) => String(n).padStart(6, '0');
/** The simulator CLI's run id, PSIM-<seed>_<compact anchor> (defined once: the CLI and the integration test use it). */
export const simRunIdFor = (seed, anchorMs) => `${SIM_RUN_PREFIX}${seed}_${compactTs(anchorMs)}`;
