// backend/evaluation/payments/prevention-select.js — threshold selection (plan P2 ruling 18): the declared grid and objective
// from config/pay-prevention-v1.json, evaluated on the selection (calibration) seeds only. This module never names the
// held-out seeds; the CLI (prevention-eval-cli.js) evaluates them once, after the choice is frozen, through a write-once report.
// Amendment A24: most enforced blocked fraud USD rests on the label-selected 3-D Secure counterfactual (simulated), so every
// candidate also gets an observed-only objective (the same costs; benefit = observed blocks only). When the observed-only
// ranking would pick a different candidate than the plan objective, the prior is kept and no new actions file is written:
// never adopt rules whose advantage rests only on the simulated counterfactual.
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { validateActionsConfig } from '../../agents/core/payment-risk/actions.js';
import { FEATURE_IDS } from '../../agents/core/payment-risk/features.js';
import { PREVENTION_DISCLOSURES } from './prevention-eval.js';
import { PAY_PREVENTION_SELECTION_SEEDS } from './seeds.js';

const NAME_RE = /^pay-prevention-v[0-9]{1,3}$/;
const TIE_USD = 0.01;
const SELECTION_POSTURE = 'enforced';
export const selectionReportPath = fileURLToPath(new URL('./reports/prevention/pay-actions-selection.json', import.meta.url));

export function loadPreventionConfig(name) {
  if (!NAME_RE.test(String(name))) throw new Error('prevention config must be named pay-prevention-vN');
  const c = JSON.parse(readFileSync(new URL(`./config/${name}.json`, import.meta.url), 'utf8'));
  const nums = (a) => Array.isArray(a) && a.length > 0 && a.every(x => typeof x === 'number' && Number.isFinite(x) && x >= 0);
  if (c.version !== name || !nums(c.grid?.threeDsMinAmount) || !nums(c.grid?.binHoldRawGte) || !(c.objective?.challengeCostUsd >= 0) || !(c.objective?.reviewCostUsd >= 0) || !(c.constraints?.challengesPer1000LegitMax > 0) || !(c.constraints?.falseDeclinesPer1000LegitMax >= 0)) throw new Error(`invalid prevention config ${name}`);
  return c;
}

/** One actions config per grid point: the base with the 3DS minimum amount and the BIN-hold threshold replaced. */
export function candidateConfigs(base, grid) {
  const out = [];
  for (const a of grid.threeDsMinAmount) for (const b of grid.binHoldRawGte) {
    const config = structuredClone(base);
    config.version = `pay-actions-cand-${a}-${b}`.replace(/\./g, '-');
    for (const r of config.rules) {
      if (r.action === 'require_3ds') r.minAmount = a;
      if (r.action === 'velocity_hold') for (const t of r.triggers) if (t.kind === 'bin') t.rawGte = b;
    }
    validateActionsConfig(config, { featureIds: FEATURE_IDS });
    out.push({ params: { threeDsMinAmount: a, binHoldRawGte: b }, config });
  }
  return out;
}

const costs = (m, obj) => m.benign.falseDeclineUsd + m.benign.challengeFailureUsd + obj.challengeCostUsd * m.benign.challenges + obj.reviewCostUsd * m.benign.reviews;
const cents = (x) => Math.round(x * 100) / 100;
export const objectiveOf = (m, obj) => cents(m.fraud.blockedUsd - costs(m, obj));
/** A24: the same costs (including simulated challenge failures: conservative), benefit = observed blocks only. */
export function observedObjectiveOf(m, obj) {
  if (typeof m.fraud.blockedObservedUsd !== 'number') throw new Error('metrics lack fraud.blockedObservedUsd (the observed / simulated split)');
  return cents(m.fraud.blockedObservedUsd - costs(m, obj));
}

export function feasible(m, c) {
  const failed = [];
  if (!(m.benign.challengesPer1000 <= c.challengesPer1000LegitMax)) failed.push('challengesPer1000LegitMax');
  if (!(m.benign.falseDeclinesPer1000 <= c.falseDeclinesPer1000LegitMax)) failed.push('falseDeclinesPer1000LegitMax');
  return { ok: failed.length === 0, failed };
}

const same = (x, y) => x.threeDsMinAmount === y.threeDsMinAmount && x.binHoldRawGte === y.binHoldRawGte;
export function choose(results, priorParams) {
  const prior = results.find(r => same(r.params, priorParams)) ?? { params: priorParams, objective: null, feasible: { ok: false } };
  const ok = results.filter(r => r.feasible.ok);
  if (!ok.length) return { ...prior, noneFeasible: true };
  const best = ok.reduce((b, r) => (r.objective > b.objective ? r : b));
  if (prior.feasible?.ok && best.objective - prior.objective <= TIE_USD) return prior;
  return best;
}

const ranking = (results, key) => results.filter(r => r.feasible.ok).slice().sort((x, y) => y[key] - x[key])
  .map(r => ({ params: r.params, objective: r.objective, observedObjective: r.observedObjective }));

/** A24: choose by the plan objective and by the observed-only objective (same tie rule); adopt only when both agree. */
export function decideSelection(results, priorParams) {
  const plan = choose(results, priorParams);
  const observedOnly = choose(results.map(r => ({ ...r, objective: r.observedObjective })), priorParams);
  const rankingsAgree = same(plan.params, observedOnly.params);
  const prior = results.find(r => same(r.params, priorParams)) ?? { params: priorParams, objective: null };
  let chosen = plan;
  let keptPriorReason = null;
  if (plan.noneFeasible) keptPriorReason = 'none_feasible';
  else if (!rankingsAgree) { chosen = prior; keptPriorReason = 'observed_only_ranking_disagrees'; }
  return {
    plan: { params: plan.params, objective: plan.objective },
    observedOnly: { params: observedOnly.params, observedObjective: results.find(r => same(r.params, observedOnly.params))?.observedObjective ?? null },
    rankingsAgree, keptPriorReason, chosen: { ...chosen, noneFeasible: plan.noneFeasible === true },
    rankings: { plan: ranking(results, 'objective'), observedOnly: ranking(results, 'observedObjective') }
  };
}

export const priorParamsOf = (base) => ({
  threeDsMinAmount: base.rules.find(r => r.action === 'require_3ds').minAmount ?? 0,
  binHoldRawGte: base.rules.find(r => r.action === 'velocity_hold').triggers.find(t => t.kind === 'bin').rawGte
});

/** Evaluate every grid candidate (enforced posture) on the selection seeds and build the selection report (writes nothing). */
export async function runSelection({ pc, base, runPosture }) {
  const seeds = PAY_PREVENTION_SELECTION_SEEDS;
  const results = [];
  for (const k of candidateConfigs(base, pc.grid)) {
    const { metrics, skipped } = await runPosture({ seeds, posture: SELECTION_POSTURE, config: k.config });
    results.push({ params: k.params, version: k.config.version, objective: objectiveOf(metrics, pc.objective), observedObjective: observedObjectiveOf(metrics, pc.objective), feasible: feasible(metrics, pc.constraints), metrics, skipped });
  }
  const priorParams = priorParamsOf(base);
  const d = decideSelection(results, priorParams);
  const isPrior = same(d.chosen.params, priorParams);
  return {
    config: pc.version, baseActions: base.version, seeds: [...seeds], posture: SELECTION_POSTURE, objective: pc.objective, constraints: pc.constraints,
    observedObjectiveDefinition: 'A24: fraud.blockedObservedUsd - benign.falseDeclineUsd - benign.challengeFailureUsd - challengeCostUsd x benign.challenges - reviewCostUsd x benign.reviews (simulated 3-D Secure blocks excluded from the benefit; costs unchanged)',
    rankings: d.rankings,
    chosen: {
      params: d.chosen.params, objective: d.chosen.objective ?? null, observedObjective: d.chosen.observedObjective ?? null,
      file: isPrior ? `${base.version}.json` : 'pay-actions-v2.json', noneFeasible: d.chosen.noneFeasible,
      planChoice: d.plan, observedOnlyChoice: d.observedOnly, rankingsAgree: d.rankingsAgree, keptPriorReason: d.keptPriorReason
    },
    candidates: results, disclosures: [...PREVENTION_DISCLOSURES], limitations: [...pc.limitations]
  };
}
