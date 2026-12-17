// backend/services/payments/disputes/ids.js — every P3 identifier (plan P3 Global Constraints): hash-derived parts use the
// digit-free alphabet (toLetters), so no id can carry a card-number-shaped digit run, and each id is a pure function of
// its subject (idempotent writes). Also the in-process keyed lock shared by the dispute and loss services (single gateway).
import { createHash } from 'crypto';
import { toLetters } from '../../../agents/core/payment-risk/hashing.js';
import { REVIEWER_ID_RE } from '../../../agents/core/safety/governance/reviewer-store.js';

const letters = (s, n) => toLetters(createHash('sha256').update(String(s)).digest('hex')).slice(0, n);
export const disputeIdFor = (disputeRef) => `PDS-${letters(`dispute:${disputeRef}`, 20)}`;
export const evidenceIdFor = (disputeId) => `PEV-${letters(`evidence:${disputeId}`, 20)}`;
export const lossIdFor = (source, ref) => `PLS-${letters(`loss:${source}:${ref}`, 20)}`;
export const postingKeyFor = (kind, ref) => `PLG-${letters(`posting:${kind}:${ref}`, 20)}`;
export const disputeCaseIdFor = (disputeId) => `CASE-PAY-${letters(`case:${disputeId}`, 12).toUpperCase()}`;
export const disputeRiskEventIdFor = (kind, ref) => `RE-PAY-${letters(`${kind}:${ref}`, 16)}`;
export const DISPUTE_ID_RE = /^PDS-[a-p]{20}$/;
export const LOSS_ID_RE = /^PLS-[a-p]{20}$/;
export const POSTING_KEY_RE = /^PLG-[a-p]{20}$/;

/** The reviewer id of a token-resolved reviewer ({ reviewerId } from the per-reviewer token), else null. The one definition
 *  (plan P3 amendment A3) for the loss service and the dispute service: a body-shaped object, a missing or malformed id is null. */
export const reviewerIdOf = (reviewer) => (reviewer && typeof reviewer.reviewerId === 'string' && REVIEWER_ID_RE.test(reviewer.reviewerId) ? reviewer.reviewerId : null);

/** withLock(key, fn): runs fn after every earlier fn of the same key settled (FIFO per key); different keys run freely. */
export function createKeyedLock() {
  const tails = new Map();
  return async function withLock(key, fn) {
    const prev = tails.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = prev.then(() => gate);
    tails.set(key, tail);
    await prev;
    try { return await fn(); } finally { release(); if (tails.get(key) === tail) tails.delete(key); }
  };
}
