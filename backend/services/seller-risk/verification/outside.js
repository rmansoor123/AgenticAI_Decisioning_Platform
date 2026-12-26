// backend/services/seller-risk/verification/outside.js — how answers of outside checks stand in the honest assessment (seller verification
// Task 3). Pure. The checks that were there before are kept beside the answers, with a keyed mark of the details that each answer was
// about: so an answer can be taken out again, and a changed seller keeps no confirmation of the old details.
import { CHECKS, checkResult } from '../checks/result.js';
import { bindingOf } from './binding.js';
import { isKey, keyedHash } from './token-box.js';

const ANSWERED_OUTSIDE = ['identity', 'bank'];
/** Why an answer is set aside, and what it can have found. */
const SET_ASIDE = { other_key: ['confirmed', 'contradicted'], other_details: ['contradicted'], unreadable: [null] };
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

/** @param answers of answersFor in service.js, or a list of check results
 *  @returns {{ checks: object[], verification?: { checksBefore, results, about }, verificationSetAside?: object[] }} the fields of an assessment; without
 *    `verification` when no answer counts. verificationSetAside: answers that are stored and cannot be used; they do not enter the decision */
export function assessedWith(seller, checksBefore, answers, key) {
  const results = counted(Array.isArray(answers) ? answers : answers?.results), setAside = answers?.setAside ?? [];
  const more = setAside.length > 0 ? { verificationSetAside: setAside } : {};
  if (results.length === 0) return { checks: checksBefore, ...more };
  const about = Object.fromEntries(results.map(r => [r.check, markOf(seller, r.check, key)]));
  return { checks: withAnswers(checksBefore, results), verification: { checksBefore, results, about }, ...more };
}

const NAMES = { identity: 'identity', bank: 'bank account' }, SAID = { confirmed: 'confirmed the seller', contradicted: 'spoke against the seller' };
const ASIDE_TEXT = {
  other_key: (name, said) => `An earlier outside ${name} check ${said}, but it was stored with another key, so it cannot be compared with the details stated now and does not count; a person should know of it.`,
  other_details: (name, said) => `An earlier outside ${name} check ${said}, but it was about other details than those stated when this assessment was made, so it does not count; a person should know of it.`,
  unreadable: (name) => `The stored answer of an outside ${name} check cannot be read and does not count.`,
};
/** The stored list of answers set aside, checked, with a sentence for each; throws when it is not such a list. */
export function setAsideView(list) {
  if (!Array.isArray(list)) throw new Error('unreadable');
  return list.map(({ check, reason, finding }) => {
    if (!ANSWERED_OUTSIDE.includes(check) || !Object.hasOwn(SET_ASIDE, reason) || !SET_ASIDE[reason].includes(finding)) throw new Error('unreadable');
    return { entry: { check, reason, finding }, sentence: ASIDE_TEXT[reason](NAMES[check], SAID[finding]) };
  });
}
/** About a stored answer that the page leaves out. */
export const droppedText = ({ check, finding }) => `The outside ${NAMES[check]} check ${SAID[finding]}, but it is not counted, because it is not known to be about the details stated now${finding === 'contradicted' ? '; a person should know of it' : ''}.`;

/** The answers that are about the details which the seller states now; without the key none can be told to be. */
export const stillAbout = (seller, { results, about }, key) => results.filter((r) => {
  const mark = markOf(seller, r.check, key);
  return mark !== null && about?.[r.check] === mark;
});
