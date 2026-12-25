// backend/evaluation/kya/farm-calibration.js — what the calibration seeds 3101-3106 decide (plan K3 Task 7), by rules fixed in
// config/kya-benchmark-v1.json before the seeds were run. Pure. Nothing here changes a file: a change is proposed in the report, made
// by hand as a new version, and measured by a second and last round.
import { farmConfigOf } from '../../agents/core/agent-identity/farm-detect.js';
import { COMMERCE_LOOKALIKES } from '../../services/kya/simulator/commerce-world.js';
import { KYA_BENCHMARK } from './benchmark-config.js';
import { measure } from './farm-dev.js';
import { pickGrey, resampler } from './farm-metrics.js';

const fault = (code) => Object.assign(new Error(code), { code });
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);

// ---- the model's band: the trainer chose it on the same seeds, by the same rule; here it is only confirmed
export function bandCheck(episodes, meta) {
  const rows = episodes.flatMap(e => e.runs.farms.checkouts).filter(c => c.y === 0 && c.score !== null);
  const found = pickGrey(rows.map(c => c.score), rows.filter(c => COMMERCE_LOOKALIKES.includes(c.kind)).map(c => c.score));
  if (found !== meta.bands.greyFrom) throw fault('band_not_the_trainers');
  return { greyFrom: found, confirmed: true, honestCheckouts: rows.length, rule: { ...KYA_BENCHMARK.band } };
}

// ---- the farm rule
/** How often the rule is asked when moves are compared; the farms of the report come from the job itself, at its own interval. */
const MOVES_EVERY_MINUTES = 60;
/** `rule`: { farm, behaviour }, the configs; `move`: of the benchmark config. */
export function movedRule(rule, { family, pattern, feature, to }) {
  const behaviour = structuredClone(rule.behaviour);
  if (!Object.hasOwn(behaviour.families[family]?.[pattern] ?? {}, feature)) throw fault('move_unknown');
  behaviour.families[family][pattern][feature] = to;
  return { farm: rule.farm, behaviour };
}
/** `metrics`: farmMetrics of the calibration. The rule stays unless the upper end of an interval is below its target. */
export function farmRuleCheck(episodes, metrics, rule, { targets, farmRule } = KYA_BENCHMARK) {
  const below = (r, target) => r.rate !== null && (r.ci95?.[1] ?? r.rate) < target;
  const defects = [...(below(metrics.farms.precision, targets.farmPrecision) ? ['farm_precision'] : []), ...(below(metrics.farms.recall, targets.farmRecall) ? ['farm_recall'] : [])];
  const bySeed = new Map(episodes.map(e => [e.seed, e.labelled]));
  const measured = (r) => { const s = measure(bySeed, farmConfigOf(r.farm, r.behaviour), { everyMinutes: MOVES_EVERY_MINUTES }); return { farms: s.farms, right: s.right, precision: s.precision, malicious: s.malicious, found: s.found, recall: s.recall, honestCheckoutsFlagged: s.honestFlagged }; };
  return {
    decision: defects.length ? 'change_proposed' : 'kept', defects, note: farmRule.note, everyMinutes: MOVES_EVERY_MINUTES, asIs: measured(rule),
    moves: farmRule.moves.map(m => ({ ...m, from: rule.behaviour.families[m.family]?.[m.pattern]?.[m.feature], ...measured(movedRule(rule, m)) }))
  };
}

// ---- the two Payments weights. The rule of agents/core/payment-risk/agent-trust.js written down again, because KYA does not import
// Payments; a test holds the two together on every checkout of a seed.
const ORDER = ['low', 'grey', 'high', 'critical'];
const higher = (a, b) => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);
const bandFor = (value, { greyFrom, highFrom, criticalFrom }) => (value >= criticalFrom ? 'critical' : value >= highFrom ? 'high' : value >= greyFrom ? 'grey' : 'low');
export const extraPoints = ({ behaviourRisk, operatorReputation }, { maxPoints, weights }) => Math.min(maxPoints, weights.kya_behaviour_risk * behaviourRisk + weights.kya_operator_reputation * operatorReputation);
/** `pay`: the score without the two numbers, and the numbers -> { value, band } with them. */
export function rescored(pay, behaviour) {
  const top = pay.band === 'low' ? pay.bands.greyFrom - 1 : pay.bands.criticalFrom - 1;
  const value = Math.max(pay.value, Math.min(top, pay.value + Math.floor(extraPoints(pay, behaviour) + 0.5)));
  const band = bandFor(value, pay.bands);
  return { value, band: higher(pay.band, band === 'critical' ? 'high' : band) };
}
/** Per seed { seed, pairs }: the checkouts with the score of the replay without the K3 services and the two numbers of the replay with them. */
export function scoredPairs(episodes) {
  return episodes.map((e) => {
    const without = new Map(e.runs.k2.checkouts.map(c => [c.step, c.pay]));
    return { seed: e.seed, pairs: e.runs.farms.checkouts.filter(c => c.y !== null && c.pay).map(c => ({ y: c.y, cents: c.approved ? c.cents : 0, pay: { ...without.get(c.step), behaviourRisk: c.pay.behaviourRisk, operatorReputation: c.pay.operatorReputation } })) };
  });
}
/** `seeds`: of scoredPairs. `active`: the block `behaviour` of the weights in use. The pair that lifts the most money within the honest limit is
 *  compared with the active one, seed by seed; it is proposed only for a clear gain, or when the active one clearly breaks the limit (S32). */
export function weightsCheck(seeds, active, { points, honestMax, minGain } = KYA_BENCHMARK.paymentsWeights) {
  const over = resampler(seeds.length);
  const total = (values, drawn = [...values.keys()]) => sum(drawn, i => values[i]);
  /** Of per-seed sums: { share, ci95 }. */
  const shareOf = (top, bottom) => {
    const of = (drawn) => { const all = total(bottom, drawn); return all ? total(top, drawn) / all : null; };
    return { share: of(), ci95: over(of) };
  };
  const isHigh = (band) => band === 'high' || band === 'critical';
  const side = (y) => seeds.map(({ pairs }) => pairs.filter(p => p.y === y));
  const [fraud, honest] = [side(1), side(0)];
  const [fraudCents, honestCount] = [fraud.map(own => sum(own, p => p.cents)), honest.map(own => own.length)];
  const measured = (risk, reputation) => {
    const weights = { maxPoints: active.maxPoints, weights: { kya_behaviour_risk: risk, kya_operator_reputation: reputation } };
    const lifted = (p) => !isHigh(p.pay.band) && isHigh(rescored(p.pay, weights).band);
    const [cents, wrong] = [fraud.map(own => sum(own.filter(lifted), p => p.cents)), honest.map(own => own.filter(lifted).length)];
    return { risk, reputation, cents, wrong, within: total(wrong) <= honestMax * total(honestCount) };
  };
  const shown = (g) => {
    const [money, lost] = [shareOf(g.cents, fraudCents), shareOf(g.wrong, honestCount)];
    const rounded = ({ share, ci95 }) => ({ share: share === null ? null : r4(share), ci95 });
    return { behaviourRisk: g.risk, operatorReputation: g.reputation, fraudLiftedUsd: Math.round(total(g.cents)) / 100, fraudLifted: rounded(money), honestLifted: total(g.wrong), honestLiftedShare: rounded(lost), within: g.within };
  };
  const grid = points.flatMap(a => points.filter(b => a + b <= active.maxPoints).map(b => measured(a, b)));
  const now = measured(active.weights.kya_behaviour_risk, active.weights.kya_operator_reputation);
  // the most money; among equals the fewest points
  const [best] = grid.filter(g => g.within).sort((a, b) => total(b.cents) - total(a.cents) || (a.risk + a.reputation) - (b.risk + b.reputation) || a.reputation - b.reputation);
  const gain = shareOf(best.cents.map((c, i) => c - now.cents[i]), fraudCents);
  const isClearGain = gain.share !== null && gain.share >= minGain && gain.ci95 !== null && gain.ci95[0] > 0;
  const broken = shareOf(now.wrong, honestCount).ci95?.[0] > honestMax;
  const reason = broken ? 'honest_limit_broken' : isClearGain ? 'clear_gain' : null;
  return {
    decision: reason ? 'change_proposed' : 'kept', reason, rule: { honestMax, minGain }, active: shown(now), chosen: shown(reason ? best : now),
    best: { ...shown(best), gain: { share: gain.share === null ? null : r4(gain.share), ci95: gain.ci95 } }, grid: grid.map(shown), fraudUsd: Math.round(total(fraudCents)) / 100, honestCheckouts: total(honestCount)
  };
}
