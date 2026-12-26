// backend/services/seller-risk/verification/outside.js — how answers of outside checks stand in the honest assessment (seller verification
// Task 3). Pure. The checks that were there before are kept beside the answers, with a keyed mark of the details that each answer was
// about: so an answer can be taken out again, and a changed seller keeps no confirmation of the old details.
import { CHECKS, checkResult } from '../checks/result.js';
import { bindingOf } from './binding.js';
import { isKey, keyedHash } from './token-box.js';

const ANSWERED_OUTSIDE = ['identity', 'bank'];
const isReal = (seller) => [undefined, null, false].includes(seller?.simulated);

/** What a real provider confirmed or contradicted; everything else says nothing new and is left out. */
function counted(results) {
  return (Array.isArray(results) ? results : []).flatMap((item) => {
    try {
      const r = checkResult(item);
      return ANSWERED_OUTSIDE.includes(r.check) && r.outcome !== 'unknown' && r.basis === 'provider' && !r.simulated ? [r] : [];
    } catch { return []; }
  });
}

/** An answer takes the place of what was unknown; a finding of an earlier check stays beside it, and the worse one decides. */
export function withAnswers(checks, results) {
  if (results.length === 0) return checks;
  return CHECKS.flatMap((check) => {
    const own = checks.filter(c => c.check === check), found = results.filter(r => r.check === check);
    return found.length === 0 ? own : [...own.filter(c => c.outcome !== 'unknown'), ...found];
  });
}

/** A keyed mark of the details stated for a check. It holds the seller id, so that equal details of two sellers cannot be seen by it. */
const markOf = (seller, check, key) => (isKey(key) && isReal(seller) ? keyedHash('assessed', JSON.stringify([seller.sellerId, check, bindingOf(seller, check, key)]), key) : null);

/** @returns {{ checks: object[], verification?: { checksBefore, results, about } }} the fields of an assessment; without `verification` when no answer counts */
export function assessedWith(seller, checksBefore, answers, key) {
  const results = counted(answers);
  if (results.length === 0) return { checks: checksBefore };
  const about = Object.fromEntries(results.map(r => [r.check, markOf(seller, r.check, key)]));
  return { checks: withAnswers(checksBefore, results), verification: { checksBefore, results, about } };
}

/** The answers that are about the details which the seller states now; without the key none can be told to be. */
export const stillAbout = (seller, { results, about }, key) => results.filter((r) => {
  const mark = markOf(seller, r.check, key);
  return mark !== null && about?.[r.check] === mark;
});
