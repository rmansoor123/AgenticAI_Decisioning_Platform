// backend/services/seller-risk/detection/view.js — what the pages show of a stored review priority (plan S3 Task 3). An explicit field list: codes, numbers and times.
// A row can be edited from outside, so the priority is made again from its own parts, and from the assessments when it names those that are stored now;
// one that differs is told to be unreadable. Without the right points nothing is shown.
import { isDeepStrictEqual } from 'node:util';
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { CHECKS } from '../checks/result.js';
import { FINDINGS } from './findings.js';
import { pointsNow } from './points.js';
import { priorityOf } from './priority.js';
import { stillAbout } from '../verification/outside.js';
import { hasTimes, madeFromOf, reviewOf } from './review.js';

/** The details stated by a seller that tell whether an answer of an outside check is still about them (verification/binding.js; a test compares). */
export const STATED = Object.freeze(['name', 'accountHolderName', 'businessName', 'documentNumber', 'country', 'routingNumber', 'accountNumber']);
/** Why a priority that was made from the assessments stored now can still rest on older details:
 *    answer_dropped        it counts an answer of an outside check that is not known to be about the details stated now (the page of the checks leaves it out)
 *    answer_set_aside      such an answer is stored and cannot be used; the priority does not count it
 *    checks_before_change  the seller stated different details over time and the links are newer than the checks, which can be about the earlier ones */
export const OLDER = Object.freeze(['answer_dropped', 'answer_set_aside', 'checks_before_change']);
const UNREAD = 'unread_';
const PARTS = [...CHECKS, 'checks', 'links', 'duplicates'];
function must(ok) { if (!ok) throw new Error('unreadable'); }

const findingOf = ({ code }) => { must(Object.hasOwn(FINDINGS, code)); return { code, group: FINDINGS[code].group }; };
const unreadOf = (note) => { const group = note.slice(UNREAD.length); must(PARTS.includes(group)); return { code: 'unread', group }; };

function olderOf(seller, madeFrom, isSameChecks, key) {
  const { verification, verificationSetAside } = isSameChecks ? seller.honestAssessment : {};
  const { at, different } = seller.linkAssessment ?? {};
  const is = {
    answer_dropped: (verification ?? null) !== null && stillAbout(seller, verification, key).length < verification.results.length,
    answer_set_aside: (verificationSetAside ?? []).length > 0,
    // ISO times of one length compare as text
    checks_before_change: isIsoTs(at) && at > madeFrom.checks.at && Object.values(different ?? {}).some(n => n > 1),
  };
  return OLDER.filter(code => is[code]);
}

function viewOf({ at, madeFrom, ...stored }, seller, points, key) {
  must(isIsoTs(at) && hasTimes(madeFrom));
  const made = priorityOf([...stored.items.map(findingOf), ...stored.notes.filter(n => n.startsWith(UNREAD)).map(unreadOf)], points);
  must(isDeepStrictEqual(stored, JSON.parse(JSON.stringify(made))));
  const today = madeFromOf(seller);
  const renewed = ['checks', 'links'].filter(part => !isDeepStrictEqual(madeFrom[part], today[part]));
  must(renewed.length > 0 || isDeepStrictEqual({ ...stored, madeFrom }, reviewOf(seller, points)));
  const older = olderOf(seller, madeFrom, !renewed.includes('checks'), key);
  return {
    state: renewed.length + older.length > 0 ? 'outdated' : 'current', renewed, older, priority: made.priority, reasons: made.items.map(({ code, points: n }) => ({ code, side: FINDINGS[code].side, points: n })),
    answered: made.basedOn.answered, of: made.basedOn.of, notes: [...made.notes], at, version: made.version,
    checksAt: madeFrom.checks.at, checksRenewedAt: madeFrom.checks.renewedAt, linksAt: madeFrom.links?.at ?? null,
  };
}

/**
 * @param {object} seller the stored data of one seller
 * @param {{ points?: Function, key?: string|null }} options key: `secret` of resolvePaymentsHashKey; without it no answer of an outside check is known to be about the
 *   details stated now
 * @returns {object|null} null: no priority was made. Else `state`: 'current'; 'outdated': `renewed` says which assessment ('checks', 'links') is another one by now, `older` (OLDER) what rests on earlier details;
 *   'unreadable'; 'unavailable': the points cannot be used. simulated: the platform made this seller up.
 */
export function reviewPriorityView(seller, { points = pointsNow, key = null } = {}) {
  const simulated = seller?.simulated === true;
  let used;
  try { used = points(); } catch { return { state: 'unavailable', simulated }; }
  const stored = seller?.reviewPriority ?? null;
  if (stored === null) return null;
  try { return { ...viewOf(stored, seller, used, key), simulated }; } catch { return { state: 'unreadable', simulated }; }
}
