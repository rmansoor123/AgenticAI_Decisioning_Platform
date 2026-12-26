// backend/services/seller-risk/detection/priority.js — who a reviewer should look at first (plan S3 Task 1). Pure: findings and points in, a sum
// and one of three priorities out. It decides nothing about a seller. Every point can be read in points-v1.json.
import { CHECKS } from '../checks/result.js';
import { FINDINGS } from './findings.js';

export const VERSION = 'seller-priority-v1';
export const PRIORITIES = Object.freeze(['high', 'normal', 'low']);
/** No finding alone is worth more. */
export const MAX_POINTS = 20;
/** With fewer answers, and nothing about links, nobody can say that a seller may wait. */
const ENOUGH_ANSWERS = 2;
const LINKS = 'links';
/** Always looked at first, by this rule and not by its points: most matches are namesakes, but none may wait. */
const FIRST = 'sanctions_list_match';

const fault = (code) => Object.assign(new Error(code), { code });
/** A finding against a seller never lowers the sum, a confirmation never raises it. */
const fits = (code, n) => Number.isInteger(n) && (FINDINGS[code].side === 'against' ? n >= 0 && n <= MAX_POINTS : n <= 0 && n >= -MAX_POINTS);
export function assertPoints(p) {
  const { points, limits } = p ?? {};
  const known = Object.keys(FINDINGS);
  if (points === null || typeof points !== 'object' || Object.keys(points).length !== known.length || !known.every(c => Object.hasOwn(points, c) && fits(c, points[c]))) throw fault('points_invalid');
  if (!Number.isInteger(limits?.high) || !(limits.low === null || (Number.isInteger(limits.low) && limits.low < limits.high))) throw fault('points_invalid');
}

const isUnread = (f) => f?.code === 'unread' && typeof f.group === 'string';
const isFinding = (f) => typeof f?.code === 'string' && Object.hasOwn(FINDINGS, f.code) && FINDINGS[f.code].group === f.group;

/**
 * @param {{ code: string, group: string }[]} findings of findingsOf
 * @param {{ points: Object<string, number>, limits: { high: number, low: number|null } }} points of points-v1.json
 * @returns {{ version, priority: 'high'|'normal'|'low', sum: number, items: { code, points }[], basedOn: { answered, of }, notes: string[] }} items: what
 *   counted, the heaviest first, also with 0 points; basedOn: how many checks gave an answer; notes: 'sanctions_match_first' (high by a
 *   rule of its own, whatever the sum), 'too_little_known', 'unread_<part>'
 */
export function priorityOf(findings, points) {
  assertPoints(points);
  if (!Array.isArray(findings) || !findings.every(f => isFinding(f) || isUnread(f))) throw fault('findings_invalid');
  const found = findings.filter(isFinding);
  const weightOf = ({ code }) => points.points[code];
  const heavier = (a, b) => Math.abs(weightOf(b)) - Math.abs(weightOf(a)) || (a.code < b.code ? -1 : 1);
  const counted = [...Map.groupBy(found, f => f.group).values()].map(list => [...list].sort(heavier)[0]).sort(heavier);
  const sum = counted.reduce((n, f) => n + weightOf(f), 0);

  const answered = counted.filter(f => f.group !== LINKS).length;
  const isLittle = answered < ENOUGH_ANSWERS;
  const isFirst = found.some(f => f.code === FIRST);
  const tooLittle = !isFirst && isLittle && answered === counted.length;
  // a link finding without weight says no more than none; told only, the priority does not depend on it
  const isNothing = !isFirst && answered === 0 && counted.every(f => weightOf(f) === 0);
  const priority = isFirst ? 'high' : tooLittle ? 'normal' : sum >= points.limits.high ? 'high' : points.limits.low !== null && sum <= points.limits.low && !isLittle ? 'low' : 'normal';
  return Object.freeze({
    version: VERSION, priority, sum: sum + 0, items: Object.freeze(counted.map(f => Object.freeze({ code: f.code, points: weightOf(f) + 0 }))), basedOn: Object.freeze({ answered, of: CHECKS.length }),
    notes: Object.freeze([...(isFirst ? ['sanctions_match_first'] : []), ...(tooLittle || isNothing ? ['too_little_known'] : []), ...findings.filter(isUnread).map(f => `unread_${f.group}`).sort()]),
  });
}

/** For sorting a queue; 0 is a tie, which the time of arrival decides. */
export const compareForReview = (a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || b.sum - a.sum;
