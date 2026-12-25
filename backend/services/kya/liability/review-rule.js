// backend/services/kya/liability/review-rule.js
/** For which parties a proposal is confirmed by two different reviewers instead of one (ruling U32). config/kya-liability-review-v1.json is the one
 *  switch; [] means one reviewer for every proposal. An override and a reopened case need two whatever it says. */
import { readFileSync } from 'fs';
import { LIABILITY_PARTIES } from '../../../agents/core/agent-identity/liability.js';

export function checkLiabilityReview(c) {
  const parties = c?.twoReviewersFor;
  const ok = c?.version === 'kya-liability-review-v1' && Array.isArray(parties) && parties.every(p => LIABILITY_PARTIES.includes(p)) && new Set(parties).size === parties.length;
  if (!ok) throw Object.assign(new Error('liability_review_invalid'), { code: 'liability_review_invalid' });
  return Object.freeze({ ...c, twoReviewersFor: Object.freeze([...parties]) });
}
/** Read when the cases start, not when this module is loaded: a broken file must not take the agent evidence of Payments with it. */
export const loadLiabilityReview = () => checkLiabilityReview(JSON.parse(readFileSync(new URL('../config/kya-liability-review-v1.json', import.meta.url), 'utf8')));
