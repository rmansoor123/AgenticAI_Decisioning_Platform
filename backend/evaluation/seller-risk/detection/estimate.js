// backend/evaluation/seller-risk/detection/estimate.js — points and limits from sellers whose truth is known (plan S3 Task 2). Pure.
import { FINDINGS } from '../../../services/seller-risk/detection/findings.js';
import { MAX_POINTS, priorityOf } from '../../../services/seller-risk/detection/priority.js';
import { HAND_POINTS } from './hand-points.js';
import { byGroups } from '../links/intervals.js';
import { fault } from '../../kya/verification-eval.js';

/** Seen less often, or in one class only, a finding keeps its hand-set value. */
export const MIN_SEEN = 20;
export const MAX_HONEST_HIGH = 0.15;
/** Not in the spec, chosen before any figure: at most this share of fraudsters may be told to wait. */
export const MAX_FRAUD_LOW = 0.10;
/** Enough to leave one out and still draw among the others. */
const MIN_SEEDS = 2;
/** Half a seller more with and half a seller more without the finding, in each class. */
const SMOOTH = 0.5;
const r2 = (x) => Math.round(x * 100) / 100;
const ofClass = (rows, c) => rows.filter(r => r.truth.class === c);

function estimateOf(code, rows, codesOf, seenOn) {
  const seen = (c) => { const list = ofClass(rows, c); return { count: list.filter(r => codesOf(r).has(code)).length, of: list.length }; };
  const fraud = seen('fraud'), honest = seen('honest');
  // never seen in one class: then the number says how the simulator is built, not how often it happens
  const seenHow = { seenOn, fraud, honest, isOneClassOnly: (fraud.count === 0) !== (honest.count === 0) };
  if (fraud.count + honest.count < MIN_SEEN || seenHow.isOneClassOnly) return { points: HAND_POINTS[code], source: 'hand_set', ...seenHow, likelihoodRatio: null, heldAt: null };
  const share = ({ count, of }) => (count + SMOOTH) / (of + 2 * SMOOTH);
  const ratio = share(fraud) / share(honest);
  const raw = Math.round(10 * Math.log10(ratio));
  const [min, max] = FINDINGS[code].side === 'against' ? [0, MAX_POINTS] : [-MAX_POINTS, 0];
  const points = Math.min(max, Math.max(min, raw)) + 0;
  return { points, source: 'measured', ...seenHow, likelihoodRatio: r2(ratio), heldAt: points === raw + 0 ? null : points === 0 ? 'side' : 'limit' };
}

/**
 * One whole number for each finding. Findings about links are counted among the sellers of S2's simulator: in the one of S1 only
 * fraudsters are ever linked to a blocked seller, which is a matter of how it is built and would be worth nothing outside.
 */
export function pointsOf({ sellers, linkSellers }) {
  const sets = new Map([...sellers.map(r => [r, new Set(r.findings.simulatedProvider.map(f => f.code))]), ...linkSellers.map(r => [r, new Set(r.findings.map(f => f.code))])]);
  const codesOf = (r) => sets.get(r);
  const estimates = Object.fromEntries(Object.entries(FINDINGS).map(([code, { group }]) => [code, group === 'links' ? estimateOf(code, linkSellers, codesOf, 'linkSellers') : estimateOf(code, sellers, codesOf, 'sellers')]));
  return { points: Object.fromEntries(Object.entries(estimates).map(([c, e]) => [c, e.points])), estimates };
}

const priorityAt = (r, points, limits) => priorityOf(r.findings.simulatedProvider, { points, limits }).priority;
/** Honest sellers who are high, each part with its own points; the interval from drawing seeds again. */
function honestHighOf(parts, high) {
  const rows = parts.flatMap(({ sellers, points }) => ofClass(sellers, 'honest').map(r => ({ seed: r.seed, isHigh: priorityAt(r, points, { high, low: null }) === 'high' })));
  return byGroups(rows, r => r.seed, r => r.isHigh);
}
/** Nobody at all is within any limit; the interval of so few seeds would not say so. */
const isWithin = ({ count, of, ci95 }) => count === 0 || (count <= MAX_HONEST_HIGH * of && ci95[1] <= MAX_HONEST_HIGH);

/**
 * high: the lowest sum at which at most 15 % of honest sellers are high, in the sellers themselves and, up to the upper end of the 95 %
 * interval, in each seed scored with the points of the others. low: the highest that at most 10 % of fraudsters stay under, or null.
 * @param {{ sellers, points, leftOut: { sellers, points }[] }} input
 */
export function limitsOf({ sellers, points, leftOut }) {
  const honest = ofClass(sellers, 'honest'), fraud = ofClass(sellers, 'fraud');
  if (honest.length === 0 || fraud.length === 0) throw fault('nothing_to_estimate');
  const share = (rows, limits, priority) => rows.filter(r => priorityAt(r, points, limits) === priority).length / rows.length;
  const sumsOf = (list, p) => list.map(r => priorityOf(r.findings.simulatedProvider, { points: p, limits: { high: 0, low: null } }).sum);
  const own = sumsOf(sellers, points);
  const all = [...own, ...leftOut.flatMap(l => sumsOf(l.sellers, l.points))];
  const least = Math.min(...own), most = Math.max(...all);
  let high = Math.min(...all);
  while (share(honest, { high, low: null }, 'high') > MAX_HONEST_HIGH || !isWithin(honestHighOf(leftOut, high))) {
    // above every sum only the rule for sanctions matches is left
    if (high > most) throw fault('no_limit_holds');
    high++;
  }
  let low = high - 1;
  while (low >= least && share(fraud, { high, low }, 'low') > MAX_FRAUD_LOW) low--;
  return { high, low: low < least ? null : low };
}

/** @returns points, limits, how they were found, and the honest sellers who are high at this limit with the points of the other seeds */
export function estimate({ sellers, linkSellers }) {
  const { points, estimates } = pointsOf({ sellers, linkSellers });
  const seeds = [...new Set(sellers.map(s => s.seed))];
  if (seeds.length < MIN_SEEDS) throw fault('too_few_seeds');
  const not = (list, seed) => list.filter(s => s.seed !== seed);
  const leftOut = seeds.map(seed => ({ sellers: sellers.filter(s => s.seed === seed), points: pointsOf({ sellers: not(sellers, seed), linkSellers: not(linkSellers, seed) }).points }));
  const limits = limitsOf({ sellers, points, leftOut });
  return { points, limits, estimates, honestHighLeftOut: honestHighOf(leftOut, limits.high) };
}
