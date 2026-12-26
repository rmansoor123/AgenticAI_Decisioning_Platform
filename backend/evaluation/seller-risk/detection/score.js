// backend/evaluation/seller-risk/detection/score.js — how good an order of review is (plan S3 Task 2). Pure. Every seed is a queue of its own.
import { compareForReview } from '../../../services/seller-risk/detection/priority.js';
import { byGroups } from '../links/intervals.js';

export const QUARTER = 0.25;
export const MIN_HONEST = 40;
const PRIORITIES = ['high', 'normal', 'low'];
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const r2 = (x) => Math.round(x * 100) / 100;
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
/** Intervals from drawing whole seeds again. */
const share = (rows, test) => byGroups(rows, r => r.seed, test);
const isFraud = (r) => r.truth.class === 'fraud';
const byKind = (rows, test) => Object.fromEntries([...Map.groupBy(rows.filter(r => r.truth.kind), r => r.truth.kind)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, list]) => [k, share(list, test)]));

/** The first quarter of one queue; who has the same rank goes by arrival (sort is stable). */
function quarterOf(rows) {
  const compare = (a, b) => (a.look.priority === undefined ? b.look.sum - a.look.sum : compareForReview(a.look, b.look));
  const sorted = [...rows].sort(compare);
  const size = Math.floor(rows.length * QUARTER);
  const last = sorted[size - 1], next = sorted[size];
  const isTie = size > 0 && next !== undefined && compare(last, next) === 0;
  const tied = isTie ? sorted.filter(r => compare(r, last) === 0) : [];
  const first = sorted.slice(0, size);
  const taken = first.filter(r => tied.includes(r)).length;
  const fraudsters = tied.filter(isFraud).length;
  const sure = first.filter(r => !tied.includes(r) && isFraud(r)).length;
  return { first, tie: { sellers: tied.length, taken, fraudsters, last: sure + Math.max(0, taken - (tied.length - fraudsters)), first: sure + Math.min(taken, fraudsters), average: sure + (tied.length ? (taken * fraudsters) / tied.length : 0) } };
}

/**
 * @param {{ seed, truth: { class, kind, country, hasForeignDocument? }, look: { priority?, sum, notes? } }[]} rows in the order of arrival; without a priority
 *   (a comparison) only the first quarter is told
 */
export function scoreOf(rows) {
  const queues = [...Map.groupBy(rows, r => r.seed).values()].map(quarterOf);
  const inFirst = new Set(queues.flatMap(q => q.first));
  const fraud = rows.filter(isFraud), honest = rows.filter(r => !isFraud(r));
  const total = (k) => sum(queues, q => q.tie[k]);
  const firstQuarter = {
    reviewed: inFirst.size, found: share(fraud, r => inFirst.has(r)), byKind: byKind(fraud, r => inFirst.has(r)),
    tieAtTheBorder: { sellers: total('sellers'), taken: total('taken'), fraudsters: total('fraudsters'), foundIfFraudstersLast: total('last'), foundIfFraudstersFirst: total('first'), foundOnAverage: r2(total('average')), rateOnAverage: fraud.length === 0 ? null : r4(total('average') / fraud.length) },
  };
  if (rows.some(r => r.look.priority === undefined)) return { firstQuarter };

  const isHigh = (r) => r.look.priority === 'high';
  const each = (list) => Object.fromEntries(PRIORITIES.map(p => [p, share(list, r => r.look.priority === p)]));
  const isLittle = (r) => r.look.notes.includes('too_little_known');
  const hasForeign = (r) => r.truth.hasForeignDocument === true;
  const average = honest.filter(isHigh).length / honest.length;
  return {
    firstQuarter,
    priorities: { fraud: each(fraud), honest: each(honest) },
    fraudHighByKind: byKind(fraud, isHigh),
    honestHigh: { all: share(honest, isHigh), byKind: byKind(honest, isHigh), foreignDocument: { with: share(honest.filter(hasForeign), isHigh), without: share(honest.filter(r => !hasForeign(r)), isHigh) } },
    countries: Object.fromEntries([...Map.groupBy(honest, r => r.truth.country)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([c, list]) => {
      const high = share(list, isHigh);
      return [c, { honest: list.length, high, aboveAverage: r4(high.count / high.of - average), isMeasured: list.length >= MIN_HONEST }];
    })),
    tooLittleKnown: { fraud: share(fraud, isLittle), honest: share(honest, isLittle) },
  };
}
