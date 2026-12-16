// backend/evaluation/payments/calibrate.js
/**
 * Payments weight calibration (R7, ruling 16). Evaluation-only (may read labels). Every candidate is scored on the cached
 * { raw, signal } of each replayed checkout through the core valueAndBand (the production scoring function itself, so
 * calibration and live scoring cannot drift; parity-tested). Coordinate search over the weights (bands and floors fixed
 * from the base file), deterministic, bounded. The objective is the mean checkout recall at high-or-above over the attack
 * patterns detectable at checkout (friendly fraud excluded and reported apart), penalised when benign high-or-above or
 * benign critical exceed the targets. All reported rates are rounded to 4 decimals.
 */
import { valueAndBand } from '../../agents/core/payment-risk/scorer.js';
import { FEATURE_IDS, FEATURES_VERSION } from '../../agents/core/payment-risk/features.js';
import { atLeast } from '../../agents/core/payment-risk/bands.js';
import { PATTERNS } from '../../services/payments/simulator/plan.js';

export const OBJECTIVE_PATTERNS = Object.freeze(PATTERNS.filter(p => p !== 'friendly_fraud'));
export const WEIGHT_BOUNDS = Object.freeze({ min: 0, max: 40 });
export const STEPS = Object.freeze([8, 4, 2, 1]);
const r4 = (x) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
const rate = (a, b) => (b ? r4(a / b) : null);
const per1000 = (a, b) => (b ? r4((a / b) * 1000) : null);

/** The core's value and band for one cached row (A1: no re-implementation of sum, rounding, cap, bands or floors). */
export function rowScore(row, weights) {
  const { value, band } = valueAndBand({ raw: row.raw, signal: row.signal }, weights);
  return { value, band };
}

export function evaluateWeights(weights, datasets) {
  const benign = { n: 0, grey: 0, high: 0, critical: 0 };
  const byPersona = {};
  const patterns = Object.fromEntries(PATTERNS.map(p => [p, { checkouts: 0, highPlus: 0, critical: 0, labels: 0, labelsDetected: 0 }]));
  for (const ds of datasets) {
    const detected = new Map(ds.labels.map(l => [l.labelId, false]));
    for (const l of ds.labels) patterns[l.pattern].labels++;
    for (const r of ds.rows) {
      const { band } = rowScore(r, weights);
      const hp = atLeast(band, 'high');
      if (r.pattern) {
        const p = patterns[r.pattern];
        p.checkouts++;
        if (hp) { p.highPlus++; detected.set(r.labelId, true); }
        if (band === 'critical') p.critical++;
      } else {
        benign.n++;
        if (band !== 'low') benign[band]++;
        const q = (byPersona[r.persona ?? 'unknown'] ||= { n: 0, grey: 0, highPlus: 0, critical: 0 });
        q.n++;
        if (band === 'grey') q.grey++;
        if (hp) q.highPlus++;
        if (band === 'critical') q.critical++;
      }
    }
    for (const l of ds.labels) if (detected.get(l.labelId)) patterns[l.pattern].labelsDetected++;
  }
  const attackHighPlus = Object.values(patterns).reduce((s, p) => s + p.highPlus, 0);
  const attackCritical = Object.values(patterns).reduce((s, p) => s + p.critical, 0);
  const benignHighPlus = benign.high + benign.critical;
  return {
    benign: {
      n: benign.n, grey: benign.grey, high: benign.high, critical: benign.critical,
      highPlusRate: rate(benignHighPlus, benign.n), criticalRate: rate(benign.critical, benign.n),
      falseDeclinePer1000: per1000(benign.critical, benign.n), challengePer1000: per1000(benign.grey, benign.n),
      byPersona: Object.fromEntries(Object.entries(byPersona).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, q]) => [k, {
        n: q.n, grey: q.grey, highPlus: q.highPlus, critical: q.critical,
        greyRate: rate(q.grey, q.n), highPlusRate: rate(q.highPlus, q.n), criticalRate: rate(q.critical, q.n), challengePer1000: per1000(q.grey, q.n)
      }]))
    },
    patterns: Object.fromEntries(Object.entries(patterns).map(([k, p]) => [k, { ...p, recallHighPlus: rate(p.highPlus, p.checkouts), recallCritical: rate(p.critical, p.checkouts), labelDetection: rate(p.labelsDetected, p.labels) }])),
    precisionHighPlus: rate(attackHighPlus, attackHighPlus + benignHighPlus), precisionCritical: rate(attackCritical, attackCritical + benign.critical)
  };
}

export function meetsTargets(m, t) {
  const failed = [];
  if (!(m.benign.highPlusRate <= t.benignHighPlusMax)) failed.push('benignHighPlusMax');
  if (!(m.benign.criticalRate <= t.benignCriticalMax)) failed.push('benignCriticalMax');
  for (const [p, min] of Object.entries(t.labelDetection || {})) if (!(m.patterns[p]?.labelDetection >= min)) failed.push(`labelDetection.${p}`);
  for (const [p, min] of Object.entries(t.checkoutRecallHighPlus || {})) if (!(m.patterns[p]?.recallHighPlus >= min)) failed.push(`checkoutRecallHighPlus.${p}`);
  return { ok: failed.length === 0, failed };
}

/** Mean attack recall at high-or-above, penalised above the benign targets scaled by `margin` (train-side headroom). */
export function objective(m, t, margin = 1) {
  const recalls = OBJECTIVE_PATTERNS.map(p => m.patterns[p]?.recallHighPlus ?? 0);
  const mean = recalls.reduce((s, x) => s + x, 0) / recalls.length;
  const over = Math.max(0, (m.benign.highPlusRate ?? 0) - t.benignHighPlusMax * margin) + Math.max(0, (m.benign.criticalRate ?? 0) - t.benignCriticalMax * margin);
  return mean - 100 * over;
}

export function searchWeights(start, datasets, { targets, rounds = 12, steps = STEPS, bounds = WEIGHT_BOUNDS, trainMargin = 1 } = {}) {
  let best = { ...start, weights: { ...start.weights } };
  let bestScore = objective(evaluateWeights(best, datasets), targets, trainMargin);
  for (let round = 0; round < rounds; round++) {
    let improved = false;
    for (const step of steps) for (const id of FEATURE_IDS) for (const dir of [1, -1]) {
      const w = best.weights[id] + dir * step;
      if (w < bounds.min || w > bounds.max) continue;
      const cand = { ...best, weights: { ...best.weights, [id]: w } };
      const s = objective(evaluateWeights(cand, datasets), targets, trainMargin);
      if (s > bestScore + 1e-9) { best = cand; bestScore = s; improved = true; }
    }
    if (!improved) break;
  }
  return { weights: best, score: bestScore };
}

export function toWeightsFile(weights, { version, base, calibrationSeeds, heldOutSeeds }) {
  return {
    version, featuresVersion: FEATURES_VERSION,
    note: `Calibrated by npm run payments:calibrate from ${base} on calibration seeds ${calibrationSeeds.join(',')}; held-out seeds ${heldOutSeeds.join(',')} decide adoption (plan P1 ruling 16). Bands and floors are the base file's.`,
    bands: { ...weights.bands }, weights: Object.fromEntries(FEATURE_IDS.map(id => [id, weights.weights[id]])), floors: (weights.floors || []).map(f => ({ ...f }))
  };
}
