// backend/services/kya/approvals.js — when a recorded first approval counts (plan K1 ruling 11), one rule for the registry,
// the admin view and the overview: it names a valid reviewer, is for the action that needs two reviewers in the operator's
// present status, and is at most SECOND_REVIEW_TTL_MS old (no readable time or one in the future: it does not count).
import { REVIEWER_ID_RE } from '../../agents/core/safety/governance/reviewer-store.js';
import { SECOND_REVIEW_TTL_MS } from './constants.js';

const TWO_PERSON_ACTION = Object.freeze({ pending: 'activate', suspended: 'reinstate' });

export const reviewerIdOf = (r) => (r && typeof r.reviewerId === 'string' && REVIEWER_ID_RE.test(r.reviewerId) ? r.reviewerId : null);

/** The first approval while it counts, else null. */
export function openApproval(op, nowMs) {
  const approval = op.pendingApproval;
  if (!reviewerIdOf(approval) || !Object.hasOwn(TWO_PERSON_ACTION, op.status) || approval.action !== TWO_PERSON_ACTION[op.status]) return null;
  const ageMs = nowMs - Date.parse(approval.at);
  return ageMs >= 0 && ageMs < SECOND_REVIEW_TTL_MS ? approval : null;
}
