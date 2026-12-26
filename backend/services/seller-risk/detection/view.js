// backend/services/seller-risk/detection/view.js — what the pages show of a stored review priority (plan S3 Task 3). An explicit field list: codes, numbers and times.
// A row can be edited from outside, so the priority is made again from its own parts, and from the assessments when it names those that are stored now;
// one that differs is told to be unreadable. Without the right points nothing is shown.
import { isDeepStrictEqual } from 'node:util';
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { CHECKS } from '../checks/result.js';
import { FINDINGS } from './findings.js';
import { pointsNow } from './points.js';
import { priorityOf } from './priority.js';
import { madeFromOf, reviewOf } from './review.js';

const UNREAD = 'unread_';
const PARTS = [...CHECKS, 'checks', 'links', 'duplicates'];
function must(ok) { if (!ok) throw new Error('unreadable'); }

const findingOf = ({ code }) => { must(Object.hasOwn(FINDINGS, code)); return { code, group: FINDINGS[code].group }; };
const unreadOf = (note) => { const group = note.slice(UNREAD.length); must(PARTS.includes(group)); return { code: 'unread', group }; };
const isMoment = (a) => isIsoTs(a.at) && (a.renewedAt === null || isIsoTs(a.renewedAt));

function viewOf({ at, madeFrom, ...stored }, seller, points) {
  must(isIsoTs(at) && isMoment(madeFrom.checks) && (madeFrom.links === null || isMoment(madeFrom.links)));
  const made = priorityOf([...stored.items.map(findingOf), ...stored.notes.filter(n => n.startsWith(UNREAD)).map(unreadOf)], points);
  must(isDeepStrictEqual(stored, JSON.parse(JSON.stringify(made))));
  const today = madeFromOf(seller);
  const renewed = ['checks', 'links'].filter(part => !isDeepStrictEqual(madeFrom[part], today[part]));
  must(renewed.length > 0 || isDeepStrictEqual({ ...stored, madeFrom }, reviewOf(seller, points)));
  return {
    state: renewed.length > 0 ? 'outdated' : 'current', renewed, priority: made.priority, reasons: made.items.map(({ code, points: n }) => ({ code, side: FINDINGS[code].side, points: n })),
    answered: made.basedOn.answered, of: made.basedOn.of, notes: [...made.notes], at, version: made.version,
    checksAt: madeFrom.checks.at, checksRenewedAt: madeFrom.checks.renewedAt, linksAt: madeFrom.links?.at ?? null,
  };
}

/**
 * @param {object} seller the stored data of one seller
 * @returns {object|null} null: no priority was made. Else `state`: 'current'; 'outdated': `renewed` says which assessment ('checks', 'links') is another one by now;
 *   'unreadable'; 'unavailable': the points cannot be used. simulated: the platform made this seller up.
 */
export function reviewPriorityView(seller, { points = pointsNow } = {}) {
  const simulated = seller?.simulated === true;
  let used;
  try { used = points(); } catch { return { state: 'unavailable', simulated }; }
  const stored = seller?.reviewPriority ?? null;
  if (stored === null) return null;
  try { return { ...viewOf(stored, seller, used), simulated }; } catch { return { state: 'unreadable', simulated }; }
}
