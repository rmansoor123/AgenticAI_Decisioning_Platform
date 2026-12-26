// backend/evaluation/seller-risk/links/intervals.js — intervals for sellers who come in groups, and honest figures under other shares of
// groups with a blocked member (plan S2 Task 5, review). Pure and seeded.
import { rated, wilson } from '../../kya/verification-eval.js';
import { createRng } from '../../../services/ato/simulator/rng.js';

export const DRAWS = 2000;
const SEED = 'seller-links-intervals';
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
/** The middle 95 % of the draws. */
function middle(values) {
  const sorted = Float64Array.from(values).sort();
  return [r4(sorted[Math.floor(0.025 * (sorted.length - 1))]), r4(sorted[Math.ceil(0.975 * (sorted.length - 1))])];
}
const redraw = (rng, list) => list.map(() => list[rng.int(0, list.length - 1)]);

/**
 * A share of sellers with an interval from drawing whole groups again. When nobody or everybody is a case, every draw says the same and
 * the interval would have no width; then it is Wilson's over the number of groups, as if each group were one seller.
 */
export function byGroups(rows, groupOf, test) {
  const { count, of, rate } = rated(rows.filter(test).length, rows.length);
  if (of === 0) return { count, of, rate, ci95: null, groups: 0, method: null };
  const groups = [...Map.groupBy(rows, groupOf).values()].map(g => ({ size: g.length, hits: g.filter(test).length }));
  if (count === 0 || count === of) return { count, of, rate, ci95: wilson(count === 0 ? 0 : groups.length, groups.length), groups: groups.length, method: 'wilson_over_groups' };
  const rng = createRng(SEED);
  const draws = Array.from({ length: DRAWS }, () => {
    let hits = 0, size = 0;
    for (let i = 0; i < groups.length; i++) { const g = groups[rng.int(0, groups.length - 1)]; hits += g.hits; size += g.size; }
    return hits / size;
  });
  return { count, of, rate, ci95: middle(draws), groups: groups.length, method: 'groups_resampled' };
}

const perGroup = (list) => ({ hits: sum(list, g => g.hits) / list.length, size: sum(list, g => g.size) / list.length });

/**
 * The share of honest sellers who are a case if another share of the groups had a blocked member: the groups of the run are weighted, no
 * new ones are made. A kind that never occurred without a blocked member (`assumedWithout`) gets the share of cases of the other kinds
 * without one, and one honest seller more in place of the blocked one.
 * @param {{ kind: string|null, withBlocked: boolean, size: number, hits: number }[]} groups size, hits: honest sellers, and cases among
 *   them; kind: null for groups whose make-up does not depend on the share
 * @returns {{ rates: { share, rate, ci95 }[], limitPassed: { when, share, ci95 }, assumedWithout: string[] }|null} limitPassed.when:
 *   'above_share' or 'below_share' (of `share`), 'never' (not even if every such group has a blocked member), 'at_every_share' (even if none
 *   has). Intervals from drawing groups again within each kind; that of `share` counts a draw that never passes the limit as 1, one that
 *   always does as 0, and is given for 'above_share' only.
 */
export function underShares(groups, shares, limit) {
  if (groups.length === 0) return null;
  const rest = groups.filter(g => g.kind === null);
  const kinds = [...Map.groupBy(groups.filter(g => g.kind !== null), g => g.kind)].map(([kind, list]) => ({ kind, n: list.length, having: list.filter(g => g.withBlocked), without: list.filter(g => !g.withBlocked) }));
  if (kinds.some(k => k.having.length === 0)) return null;

  /** cases and sellers as [at share 0, more at share 1] */
  function lines(parts, fixed) {
    const seen = parts.flatMap(k => k.without);
    const usual = seen.length === 0 ? 0 : sum(seen, g => g.hits) / sum(seen, g => g.size);
    const hits = [sum(fixed, g => g.hits), 0], size = [sum(fixed, g => g.size), 0];
    for (const { n, having, without } of parts) {
      const yes = perGroup(having);
      const no = without.length > 0 ? perGroup(without) : { size: yes.size + 1, hits: usual * (yes.size + 1) };
      hits[0] += n * no.hits; hits[1] += n * (yes.hits - no.hits);
      size[0] += n * no.size; size[1] += n * (yes.size - no.size);
    }
    return { hits, size };
  }
  const at = ({ hits, size }, share) => (hits[0] + share * hits[1]) / (size[0] + share * size[1]);

  const measured = lines(kinds, rest);
  const rng = createRng(SEED);
  const draws = Array.from({ length: DRAWS }, () => lines(kinds.map(k => ({ ...k, having: redraw(rng, k.having), without: redraw(rng, k.without) })), redraw(rng, rest)));
  /** How far the cases are over the limit, a straight line in the share: [at 0, at 1]. */
  const over = ({ hits, size }) => { const none = hits[0] - limit * size[0]; return [none, none + hits[1] - limit * size[1]]; };
  const crossing = ([none, all]) => none / (none - all);
  function passedFrom(line) { const [none, all] = over(line); return none > 0 ? 0 : all <= 0 ? 1 : crossing([none, all]); }
  function limitPassed() {
    const [none, all] = over(measured);
    if (none <= 0 && all <= 0) return { when: 'never', share: null, ci95: null };
    if (none > 0 && all > 0) return { when: 'at_every_share', share: null, ci95: null };
    const share = r4(crossing([none, all]));
    return none > 0 ? { when: 'below_share', share, ci95: null } : { when: 'above_share', share, ci95: middle(draws.map(passedFrom)) };
  }
  return {
    rates: shares.map(share => ({ share, rate: r4(at(measured, share)), ci95: middle(draws.map(d => at(d, share))) })),
    limitPassed: limitPassed(),
    assumedWithout: kinds.filter(k => k.without.length === 0).map(k => k.kind),
  };
}
