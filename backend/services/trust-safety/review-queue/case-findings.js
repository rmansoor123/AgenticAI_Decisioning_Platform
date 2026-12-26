// backend/services/trust-safety/review-queue/case-findings.js
/**
 * Cases with `noFinding` were opened only because a safety check failed or was late. They say nothing about the seller, so scores and
 * counts over a seller's cases leave them out until a human confirmed a violation.
 */
export const countsAgainstSeller = (c) => !c?.noFinding || c.resolution === 'FRAUD_CONFIRMED' || c.resolution?.label === 'violation';
