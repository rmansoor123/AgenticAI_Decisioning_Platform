// backend/evaluation/ato/calibrate.js
/**
 * ATO weight calibration (R3; plan ATO-2 ruling 3). Evaluation-only (may read labels). Every candidate is scored on the
 * cached { raw, signal } of each replayed event (features do not depend on weights): eventBand mirrors scoreFeatures
 * exactly (parity-tested), the kill chain is replayed per seller with the live engine and config, and the effective band
 * is max(event band, chain band), as in prevention. The scoring core stays label-blind: labels are used only here.
 * benignSpreadChain (Task 2 review carry): benign events the kill chain alone made high without time compression
 * (a risky login, then email/bank/payout changes spread across the week); `sellers` counts never-attacked sellers.
 */
import { bandFor, validateWeights } from '../../agents/core/account-security/scorer.js';
import { FEATURES_VERSION } from '../../agents/core/account-security/features.js';
import { advanceChain, emptyChain, stepFromEvent } from '../../agents/core/account-security/kill-chain.js';
import { BAND_RANK } from '../../agents/core/account-security/bands.js';
import { createRng } from '../../services/ato/simulator/rng.js';
import { ACCOUNT_TAKEOVER_TYPES } from './datasets.js';

export const TARGETS = Object.freeze({ benignHighRateMax: 0.02, attackGreyCoverageMin: 1, accountTakeoverHighRateMin: 0.8 });
export const WEIGHT_BOUNDS = Object.freeze({ min: 0, max: 60 });
export const STEPS = Object.freeze([10, 5, 2, 1]);
export const TRAVEL_CRITICAL_OPTIONS = Object.freeze([1000, 2000, 5000, null]);
export const MISMATCH_CRITICAL_OPTIONS = Object.freeze([true, false]);
const FIXED_ZERO = new Set(['campaign_infra']);   // reserved until ATO-4
const roundHalfUp = (x) => Math.floor(x + 0.5);
const maxBand = (a, b) => (BAND_RANK[a] >= BAND_RANK[b] ? a : b);
const round = (x, d = 4) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d);

export function criticalList({ travel, mismatch }) {
  const out = [];
  if (travel !== null) out.push({ feature: 'travel_kmh', rawGte: travel });
  if (mismatch) out.push({ feature: 'session_mismatch', rawEq: 'device' });
  return out;
}

/** Same value and band as scoreFeatures({ raw, signal }, weights, bands), without building the factor list. */
export function eventBand(row, weights, bands) {
  let sum = 0;
  for (const id in weights.weights) {
    const w = weights.weights[id];
    const s = row.signal[id];
    if (typeof s === 'number' && Number.isFinite(s) && w > 0) sum += w * s;
  }
  const value = Math.min(100, roundHalfUp(sum));
  const critical = (weights.critical || []).some(c => {
    const r = row.raw[c.feature];
    return r !== null && r !== undefined && ('rawGte' in c ? Number(r) >= c.rawGte : r === c.rawEq);
  });
  return { value, band: bandFor(value, critical, bands) };
}

export function evaluateWeights(weights, datasets, { bands, chainConfig }) {
  let benignScored = 0;
  let benignHigh = 0;
  let benignGrey = 0;
  let spreadHigh = 0;
  const spreadSellers = new Set();
  const cleanSellers = new Set();
  const labelMax = new Map();
  const labelType = new Map();
  for (const ds of datasets) {
    for (const l of ds.labels) { labelMax.set(`${ds.seed}:${l.labelId}`, 'low'); labelType.set(`${ds.seed}:${l.labelId}`, l.attackType); }
    const attacked = new Set(ds.labels.map(l => l.sellerId));
    const chains = new Map();
    for (const r of ds.rows) {
      const ev = eventBand(r, weights, bands);
      const current = chains.get(r.sellerId) || emptyChain({ chainId: r.sellerId, accountField: 'accountId', accountId: r.sellerId });
      const { state } = advanceChain(current, stepFromEvent(r, { band: ev.band, raw: r.raw }), chainConfig, { highFrom: bands.highFrom });
      chains.set(r.sellerId, state);
      const effective = maxBand(ev.band, bandFor(state.score, false, bands));
      if (r.labelId) {
        const k = `${ds.seed}:${r.labelId}`;
        labelMax.set(k, maxBand(labelMax.get(k), effective));
      } else {
        benignScored++;
        if (effective === 'high') benignHigh++;
        else if (effective === 'grey') benignGrey++;
        // Task 2 carry: a chain (not the event) makes a benign event high with no time compression, i.e. a risky login
        // then sensitive changes spread across the week
        const spread = effective === 'high' && ev.band !== 'high' && !state.reasons.includes('compressed');
        if (spread) spreadHigh++;
        if (!attacked.has(r.sellerId)) {
          cleanSellers.add(`${ds.seed}:${r.sellerId}`);
          if (spread) spreadSellers.add(`${ds.seed}:${r.sellerId}`);
        }
      }
    }
  }
  const entries = [...labelMax.entries()];
  const ofType = (pred) => entries.filter(([k]) => pred(labelType.get(k)));
  const rate = (xs, min) => (xs.length ? xs.filter(([, b]) => BAND_RANK[b] >= BAND_RANK[min]).length / xs.length : null);
  const takeovers = ofType(t => ACCOUNT_TAKEOVER_TYPES.includes(t));
  const stuffing = ofType(t => t === 'credential_stuffing');
  const types = [...new Set(labelType.values())].sort();
  return {
    benignScored,
    benignHighRate: benignScored ? benignHigh / benignScored : 0,
    benignGreyRate: benignScored ? benignGrey / benignScored : 0,
    labels: entries.length,
    attackGreyCoverage: rate(entries, 'grey') ?? 1,
    accountTakeoverHighRate: rate(takeovers, 'high') ?? 0,
    stuffing: { labels: stuffing.length, greyRate: rate(stuffing, 'grey'), highRate: rate(stuffing, 'high') },
    benignSpreadChain: { highEvents: spreadHigh, rate: benignScored ? spreadHigh / benignScored : 0, sellers: spreadSellers.size, cleanSellers: cleanSellers.size },
    byType: Object.fromEntries(types.map(t => { const xs = ofType(x => x === t); return [t, { labels: xs.length, grey: rate(xs, 'grey'), high: rate(xs, 'high') }]; }))
  };
}

/** Minimised on the train seeds. Hinge penalties on the three targets, a friction term, and a small pull towards v1.
 *  `trainTargets` may raise the takeover target for training only (fix round 1, ruling 2: headroom over the 0.8
 *  acceptance target); meetsTargets always uses TARGETS. */
export function objective(m, weights, start, trainTargets = {}) {
  const takeoverMin = trainTargets.accountTakeoverHighRateMin ?? TARGETS.accountTakeoverHighRateMin;
  const drift = Object.keys(weights.weights).reduce((t, id) => t + Math.abs(weights.weights[id] - (start.weights[id] ?? 0)), 0);
  return 100 * Math.max(0, m.benignHighRate - TARGETS.benignHighRateMax)
    + 50 * (1 - m.attackGreyCoverage)
    + 30 * Math.max(0, takeoverMin - m.accountTakeoverHighRate)
    + 5 * m.benignGreyRate
    + 0.001 * drift;
}

export const meetsTargets = (m) => m.benignHighRate <= TARGETS.benignHighRateMax && m.attackGreyCoverage >= TARGETS.attackGreyCoverageMin && m.accountTakeoverHighRate >= TARGETS.accountTakeoverHighRateMin;

/**
 * Domain priors (fix round 1, ruling 1), declared in the calibration config: `minWeights` floors per feature,
 * `travelCriticalMaxKmh` (the impossible-travel critical must exist at or below it), `requireDeviceSwitchCritical`
 * (the in-session device-switch critical may not be removed). They bound the search space; they are not penalties.
 * Returns the list of violations (empty when the weights respect the priors or there are none).
 */
export function violatesPriors(weights, priors) {
  if (!priors) return [];
  const out = [];
  for (const [id, min] of Object.entries(priors.minWeights || {})) {
    if (!((weights.weights[id] ?? 0) >= min)) out.push(`${id} weight ${weights.weights[id] ?? 0} < ${min}`);
  }
  const crit = weights.critical || [];
  if (priors.travelCriticalMaxKmh !== undefined && priors.travelCriticalMaxKmh !== null) {
    const travel = crit.filter(c => c.feature === 'travel_kmh' && 'rawGte' in c).map(c => c.rawGte);
    if (!travel.length) out.push(`travel critical missing (max ${priors.travelCriticalMaxKmh} km/h)`);
    else if (Math.min(...travel) > priors.travelCriticalMaxKmh) out.push(`travel critical ${Math.min(...travel)} > ${priors.travelCriticalMaxKmh} km/h`);
  }
  if (priors.requireDeviceSwitchCritical && !crit.some(c => c.feature === 'session_mismatch' && c.rawEq === 'device')) out.push('session_mismatch device critical missing');
  return out;
}

/** The critical options the priors allow: travel thresholds <= the max (plus the max itself), device switch kept. */
export function criticalOptions(priors) {
  const max = priors?.travelCriticalMaxKmh;
  const travel = max === undefined || max === null ? [...TRAVEL_CRITICAL_OPTIONS] : [...new Set([...TRAVEL_CRITICAL_OPTIONS.filter(t => t !== null && t <= max), max])].sort((a, b) => a - b);
  const mismatch = priors?.requireDeviceSwitchCritical ? [true] : [...MISMATCH_CRITICAL_OPTIONS];
  return { travel, mismatch };
}

/** Seeded coordinate descent per critical option (travel threshold x device-switch rule), with random restarts,
 *  inside the bounds [max(WEIGHT_BOUNDS.min, priors.minWeights[id]), WEIGHT_BOUNDS.max]. */
export function searchWeights({ datasets, start, bands, chainConfig, seed = 1, restarts = 2, maxRounds = 12, steps = STEPS, priors = null, trainTargets = {} }) {
  const ids = Object.keys(start.weights).filter(id => !FIXED_ZERO.has(id));
  const floor = (id) => Math.max(WEIGHT_BOUNDS.min, priors?.minWeights?.[id] ?? WEIGHT_BOUNDS.min);
  const clamp = (id, v) => Math.max(floor(id), Math.min(WEIGHT_BOUNDS.max, v));
  const score = (w) => { const m = evaluateWeights(w, datasets, { bands, chainConfig }); return { m, j: objective(m, w, start, trainTargets) }; };
  const options = criticalOptions(priors);
  let best = null;
  for (const travel of options.travel) {
    for (const mismatch of options.mismatch) {
      const critical = criticalList({ travel, mismatch });
      const rng = createRng(`ato-calibrate:${seed}:${travel}:${mismatch}`);
      for (let r = 0; r < restarts; r++) {
        let w = { ...start, critical, weights: { ...start.weights } };
        for (const id of FIXED_ZERO) if (id in w.weights) w.weights[id] = 0;
        for (const id of ids) w.weights[id] = clamp(id, w.weights[id]);
        if (r > 0) for (const id of ids) w.weights[id] = clamp(id, start.weights[id] + rng.int(-10, 10));
        let cur = score(w);
        for (let round = 0; round < maxRounds; round++) {
          let improved = false;
          for (const step of steps) {
            for (const id of ids) {
              for (const dir of [1, -1]) {
                const v = clamp(id, w.weights[id] + dir * step);
                if (v === w.weights[id]) continue;
                const cand = { ...w, weights: { ...w.weights, [id]: v } };
                const res = score(cand);
                if (res.j < cur.j - 1e-9) { w = cand; cur = res; improved = true; }
              }
            }
          }
          if (!improved) break;
        }
        if (!best || cur.j < best.j - 1e-9) best = { weights: w, m: cur.m, j: cur.j, critical: { travel, mismatch } };
      }
    }
  }
  if (best && violatesPriors(best.weights, priors).length) throw new Error(`search returned weights that violate the priors: ${violatesPriors(best.weights, priors).join('; ')}`);
  return best;
}

const summary = (m) => ({
  benignScored: m.benignScored, benignHighRate: round(m.benignHighRate), benignGreyRate: round(m.benignGreyRate), labels: m.labels,
  attackGreyCoverage: round(m.attackGreyCoverage), accountTakeoverHighRate: round(m.accountTakeoverHighRate),
  stuffing: { labels: m.stuffing.labels, greyRate: round(m.stuffing.greyRate), highRate: round(m.stuffing.highRate) },
  benignSpreadChain: { ...m.benignSpreadChain, rate: round(m.benignSpreadChain.rate) },
  byType: Object.fromEntries(Object.entries(m.byType).map(([t, v]) => [t, { labels: v.labels, grey: round(v.grey), high: round(v.high) }]))
});

export function toWeightsFile(best, { version = 'ato-weights-v2', start, trainSeeds, heldOutSeeds, train, heldOut, bands, killChainVersion, config = null, priors = null, trainTargets = {} }) {
  return validateWeights({
    version,
    featuresVersion: FEATURES_VERSION,   // the features the candidate was calibrated on (may be newer than start's)
    description: 'ATO-2 calibrated weights (backend/evaluation/ato/calibrate-cli.js; plan ATO-2 ruling 3). Points per unit signal, sum capped at 100; critical factors force high. Changing any number requires a new version file; every score records weightsVersion.',
    weights: { ...best.weights.weights },
    critical: best.weights.critical.map(c => ({ ...c })),
    calibration: {
      tool: 'backend/evaluation/ato/calibrate-cli.js', killChainVersion, bands: { ...bands }, trainSeeds, heldOutSeeds,
      startVersion: start.version, objective: round(best.j, 6), critical: best.critical, targets: TARGETS,
      ...(config ? { config, priors, trainTargets } : {}),
      train: summary(train), heldOut: summary(heldOut), meetsTargets: meetsTargets(heldOut)
    }
  });
}

export { summary as metricsSummary };
