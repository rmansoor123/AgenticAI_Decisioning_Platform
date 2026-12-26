// backend/services/seller-risk/detection/review.js — the review priority that follows from the assessments stored with a seller (plan S3 Task 3). Pure. The same
// assessments always give the same answer, so whether a stored priority is still the right one can be found out by making it again.
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { findingsOf } from './findings.js';
import { priorityOf } from './priority.js';

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** As the database gives it back. */
const plain = (x) => JSON.parse(JSON.stringify(x));

/** Which assessment this was. `renewedAt`: made again after an outside check, while `at` stays. */
const nameOf = (a) => (isRecord(a) ? { version: a.version ?? null, at: a.at ?? null, renewedAt: a.renewedAt ?? null } : null);

/** @param {object} seller the stored data of one seller */
export const madeFromOf = (seller) => plain({ checks: nameOf(seller?.honestAssessment), links: nameOf(seller?.linkAssessment) });

const isMoment = (a) => isIsoTs(a.at) && (a.renewedAt === null || isIsoTs(a.renewedAt));
/** Whether the assessments named there have real times. Without them nobody can tell a newer one, and no page can show the priority. */
export const hasTimes = ({ checks, links }) => isMoment(checks) && (links === null || isMoment(links));

/**
 * @param {object} points of points.js
 * @returns {object|null} the answer of priorityOf with `madeFrom`; null without an honest assessment: that seller has not been assessed, and what
 *   links alone would give was never measured. Links that are missing or could not be read are noted (`unread_links`).
 */
export function reviewOf(seller, points) {
  const honest = seller?.honestAssessment;
  if (!isRecord(honest)) return null;
  const findings = findingsOf({ checks: honest.checks, duplicates: honest.duplicates, links: seller.linkAssessment ?? null });
  return plain({ ...priorityOf(findings, points), madeFrom: madeFromOf(seller) });
}
