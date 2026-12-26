// backend/evaluation/seller-risk/links/score.js — the tables of the measurement of links (plan S2 Task 5). Pure. Every share carries its
// counts, a 95 % interval and the method of that interval: returning sellers stand alone (`wilson`), the others come in groups.
import { rated } from '../../kya/verification-eval.js';
import { HONEST_GROUPS, KEEPS_STRONG, MAY_KNOW_BLOCKED, RETURN_CLASSES } from '../../../services/seller-risk/simulator/links-plan.js';
import { byGroups, underShares } from './intervals.js';

/** Set in the design, before the first measurement. */
export const TARGETS = Object.freeze({
  returningWithStrongDetailFound: Object.freeze({ atLeast: 0.7 }),
  honestLinkedToBlocked: Object.freeze({ atMost: 0.01 }),
});
/** Other shares of families, couples, offices, accountants and agencies with a blocked member. */
export const OTHER_SHARES = Object.freeze([1 / 12, 1 / 6, 1 / 3]);
const MOMENTS = ['atSignup', 'atEnd'];

const alone = (rows, test) => ({ ...rated(rows.filter(test).length, rows.length), method: 'wilson' });
const share = (rows, test) => byGroups(rows, groupOf, test);
const per = (names, rowsOf, table) => Object.fromEntries(names.map(n => [n, table(rowsOf(n))]));

/**
 * @param {{ sellerId: string, truth: object, result: object }[]} rows one per seller; truth of planLinks, result of assessAll
 */
export function scoreOf(rows) {
  const truths = new Map(rows.map(r => [r.sellerId, r.truth]));
  const honest = rows.filter(r => r.truth.class === 'honest');
  const returning = rows.filter(r => r.truth.role === 'returning');
  const ring = rows.filter(r => r.truth.role === 'ring');
  const first = new Map();
  for (const r of ring) { const at = groupOf(r); if (!first.has(at)) first.set(at, r.sellerId); }

  // found: linked to a blocked seller, and one of these is the seller it was before; not by an accident
  const isFound = (r) => r.result.atSignup.blocked === 'linked_to_blocked' && r.result.atSignup.linkedBlocked.includes(r.truth.predecessor);
  const returns = (list) => ({
    found: alone(list, isFound), noteOnly: alone(list, r => r.result.atSignup.blocked === 'near_blocked'), nothingSaid: alone(list, r => r.result.atSignup.blocked === null),
    foundByS1: alone(list, r => r.result.atSignup.blockedDuplicates.includes(r.truth.predecessor)), unreadableDetail: alone(list, r => r.result.unreadable.length > 0),
  });
  const keepStrong = returning.filter(r => KEEPS_STRONG.includes(r.truth.returned));

  const withOwnRing = (r, ids) => ids.some(id => id !== r.sellerId && truths.get(id).role === 'ring' && groupOf({ sellerId: id, truth: truths.get(id) }) === groupOf(r));
  const later = ring.filter(r => first.get(groupOf(r)) !== r.sellerId);
  const CASES = {
    linkedToBlocked: l => l.blocked === 'linked_to_blocked', nearBlocked: l => l.blocked === 'near_blocked', linkedOrNoted: l => ['linked_to_blocked', 'near_blocked'].includes(l.blocked),
    inGroupWithFraudster: l => l.group.some(id => truths.get(id).class === 'fraud'), linkedToBlockedByS1: l => l.blockedDuplicates.length > 0,
  };
  const wrong = (at) => (list) => Object.fromEntries(Object.entries(CASES).map(([name, test]) => [name, share(list, r => test(r.result[at]))]));
  const honestGroups = [...Map.groupBy(honest, groupOf).values()].map(list => ({ list, kind: list[0].truth.role, withBlocked: list[0].truth.knowsBlocked }));
  const underOther = (test) => underShares(honestGroups.map(({ list, kind, withBlocked }) => ({ kind: MAY_KNOW_BLOCKED.includes(kind) ? kind : null, withBlocked, size: list.length, hits: list.filter(r => test(r.result.atSignup)).length })), OTHER_SHARES, TARGETS.honestLinkedToBlocked.atMost);
  const honestAt = (at) => ({
    all: wrong(at)(honest),
    byKind: per([...HONEST_GROUPS, 'ordinary'], k => honest.filter(r => r.truth.role === k), wrong(at)),
    honestWhoKnowABlockedSeller: per(HONEST_GROUPS.filter(k => honest.some(r => r.truth.role === k && r.truth.knowsBlocked)), k => honest.filter(r => r.truth.role === k && r.truth.knowsBlocked), wrong(at)),
    allOthers: wrong(at)(honest.filter(r => !r.truth.knowsBlocked)),
  });

  const result = {
    sellers: { all: rows.length, honest: honest.length, returning: returning.length, ringMembers: ring.length, junk: rows.filter(r => r.truth.role === 'junk').length, banned: rows.filter(r => r.truth.role === 'banned').length },
    returning: { all: returns(returning), keepOneStrongDetail: returns(keepStrong), byClass: per([...RETURN_CLASSES], c => returning.filter(r => r.truth.returned === c), returns) },
    ringMembers: {
      atSignup: {
        found: share(ring, r => withOwnRing(r, r.result.atSignup.group)), foundByS1: share(ring, r => withOwnRing(r, r.result.atSignup.duplicates)),
        foundWithoutTheFirst: share(later, r => withOwnRing(r, r.result.atSignup.group)), foundByS1WithoutTheFirst: share(later, r => withOwnRing(r, r.result.atSignup.duplicates)),
      },
      atEnd: { found: share(ring, r => withOwnRing(r, r.result.atEnd.group)), foundByS1: share(ring, r => withOwnRing(r, r.result.atEnd.duplicates)) },
    },
    junk: returnsOfJunk(rows.filter(r => r.truth.role === 'junk')),
    honest: {
      groups: per([...HONEST_GROUPS], k => honestGroups.filter(g => g.kind === k), list => { const n = list.filter(g => g.withBlocked).length; return { groups: list.length, withBlocked: n, share: list.length === 0 ? null : n / list.length }; }),
      ...Object.fromEntries(MOMENTS.map(at => [at, honestAt(at)])),
      underOtherShares: Object.fromEntries(Object.entries(CASES).map(([name, test]) => [name, underOther(test)])),
    },
    groupsTooLarge: share(rows, r => r.result.atEnd.tooLarge),
    // the answer about direct links stays; only "nothing further out" may not be said
    widerCircleNotWhole: share(rows, r => r.result.atEnd.groupPartial),
  };
  return { targets: targetsOf(result), ...result };
}

/** Ids carry the run, so a group number counts within its run; who shares nothing is a group alone. */
function groupOf({ sellerId, truth }) { return truth.group === null ? sellerId : `${sellerId.slice(0, sellerId.lastIndexOf('-'))}:${truth.group}`; }
const returnsOfJunk = (list) => ({ linkedToBlocked: share(list, r => r.result.atSignup.blocked === 'linked_to_blocked'), noteOnly: share(list, r => r.result.atSignup.blocked === 'near_blocked') });

/** Judged by the measured share. `intervalAgrees`: the whole interval is on the same side of the target. */
function verdict(measured, { atLeast, atMost }) {
  const isMet = (x) => (atLeast !== undefined ? x >= atLeast : x <= atMost);
  if (measured.rate === null) return { verdict: 'not_measured', measured };
  const met = isMet(measured.count / measured.of);   // not the rounded rate
  return { ...(atLeast !== undefined ? { atLeast } : { atMost }), verdict: met ? 'met' : 'missed', intervalAgrees: measured.ci95.every(x => isMet(x) === met), measured };
}
const targetsOf = ({ returning, honest }) => ({
  returningWithStrongDetailFound: verdict(returning.keepOneStrongDetail.found, TARGETS.returningWithStrongDetailFound),
  honestLinkedToBlocked: {
    ...verdict(honest.atSignup.all.linkedToBlocked, TARGETS.honestLinkedToBlocked),
    underAssumedShares: Object.fromEntries(MAY_KNOW_BLOCKED.map(k => [k, honest.groups[k].share])),
    // one share for all these kinds; null: met at every share
    missedAboveShare: honest.underOtherShares.linkedToBlocked?.limitPassedAbove ?? null,
  },
});
