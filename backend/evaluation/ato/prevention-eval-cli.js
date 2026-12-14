// backend/evaluation/ato/prevention-eval-cli.js
/**
 * npm run ato:evaluate-prevention -- [--seeds 201,202,203,204,205,206] [--posture both|enforced|as_configured]
 *   [--sellers 30] [--minutes 60] [--history-days 14]
 * Free and offline (in-process replay; private in-memory registry and db; no Kafka, no LLM). Prints, per posture and over
 * all seeds: attacks stopped before cash-out by type (with label counts), first-stop stages, dollars held, step-up
 * challenge outcomes by actor class, legitimate friction (actual and would-be), the MFA-fatigue push step-up limitation
 * and the simulator "oracle precision" per policy (evaluation-only; it never feeds the promotion gates).
 */
import path from 'path';
import process from 'process';
import { fileURLToPath } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { evaluatePrevention, POSTURES, WATCH_MODES, CAMPAIGN_BOOST_MODES } from './prevention-eval.js';
import { DATASET_DEFAULTS, planFor } from './datasets.js';
import { ALL_CAMPAIGN_TYPES } from '../../services/ato/simulator/plan.js';
import { loadModelMeta } from '../../services/ato/model/model-meta.js';
import { captureVectors, scoreWithOnnx, benchmarkLookupBackend, verifyOnnxFile, ONNX_PATH } from './onnx-scoring.js';

const FLAGS = Object.freeze({ seeds: 'value', posture: 'value', sellers: 'value', minutes: 'value', 'history-days': 'value', watch: 'value', 'campaign-boost': 'value', ring: 'boolean', model: 'value' });
export const DEFAULT_SEEDS = '201,202,203,204,205,206';
export const USAGE = 'Usage: npm run ato:evaluate-prevention -- [--seeds 201,...] [--posture both|enforced|as_configured] [--sellers 30] [--minutes 60] [--history-days 14] [--watch none|all|both] [--campaign-boost off|on|both] [--ring] [--model onnx]\n  Free and offline. Prints stop-before-cash-out by attack type, challenge outcomes by actor, friction and oracle precision.';

const addInto = (target, source) => { for (const [k, v] of Object.entries(source)) target[k] = (target[k] || 0) + v; return target; };

export function mergeReports(reports) {
  const out = {
    seeds: reports.map(r => r.seed), events: 0, benignLogins: 0,
    friction: { benignStepUps: 0, benignStepUpFailures: 0, benignRevokes: 0, benignHolds: 0, benignHeldUsd: 0, falseLockCases: 0 },
    wouldBe: { stepUps: 0, revokes: 0, holds: 0, heldUsd: 0, locksOnBenignSellers: 0 },
    byType: {}, accountTakeover: { labels: 0, withCashout: 0, stoppedBeforeCashout: 0 },
    heldUsd: 0, stoppedPayoutUsd: 0, attackPayoutUsd: 0, actions: {}, challenges: { total: {}, byActor: {} }, oracle: {},
    mfaFatiguePushStepUp: { challenges: 0, passed: 0 },
    effectiveBands: { benignDecided: 0, benignHigh: 0, benignGrey: 0 },
    bankChange: { benignEvents: 0, benignWithAction: 0, wouldBeStepUps: 0 },
    campaigns: { hitEvents: 0, benignHitEvents: 0, attackHitEvents: 0, benignHitAccounts: 0, detected: 0, benignMembers: 0, attackCampaigns: 0, falseCampaigns: 0, mixedCampaigns: 0 }
  };
  for (const r of reports) {
    out.events += r.events;
    out.benignLogins += r.benignLogins;
    for (const k of Object.keys(out.friction)) out.friction[k] += r.friction[k];
    addInto(out.wouldBe, r.friction.wouldBe);
    addInto(out.accountTakeover, r.attacks.accountTakeover);
    out.heldUsd += r.attacks.heldUsd;
    out.stoppedPayoutUsd += r.attacks.stoppedPayoutUsd;
    out.attackPayoutUsd += r.attacks.attackPayoutUsd;
    for (const [t, v] of Object.entries(r.attacks.byType)) {
      const m = (out.byType[t] ||= { labels: 0, withCashout: 0, stoppedBeforeCashout: 0, firstStopStages: {} });
      m.labels += v.labels; m.withCashout += v.withCashout; m.stoppedBeforeCashout += v.stoppedBeforeCashout;
      addInto(m.firstStopStages, v.firstStopStages);
    }
    for (const [p, v] of Object.entries(r.actions.byPolicy)) addInto((out.actions[p] ||= {}), v);
    addInto(out.challenges.total, r.challenges.total);
    for (const [a, v] of Object.entries(r.challenges.byActor)) addInto((out.challenges.byActor[a] ||= {}), v);
    for (const [p, v] of Object.entries(r.oraclePrecision)) { const o = (out.oracle[p] ||= { actions: 0, onAttack: 0 }); o.actions += v.actions; o.onAttack += v.onAttack; }
    addInto(out.mfaFatiguePushStepUp, r.limitations.mfaFatiguePushStepUp);
    addInto(out.bankChange, r.friction.bankChange);
    if (r.campaigns) for (const k of Object.keys(out.campaigns)) out.campaigns[k] += r.campaigns[k] || 0;
    if (r.effectiveBands) for (const k of ['benignDecided', 'benignHigh', 'benignGrey']) out.effectiveBands[k] += r.effectiveBands[k];
  }
  out.friction.stepUpsPer1000BenignLogins = out.benignLogins ? Math.round((out.friction.benignStepUps / out.benignLogins) * 100000) / 100 : null;
  out.wouldBe.stepUpsPer1000BenignLogins = out.benignLogins ? Math.round((out.wouldBe.stepUps / out.benignLogins) * 100000) / 100 : null;
  const eb = out.effectiveBands;
  eb.benignHighRate = eb.benignDecided ? Math.round((eb.benignHigh / eb.benignDecided) * 10000) / 10000 : null;
  eb.benignGreyRate = eb.benignDecided ? Math.round((eb.benignGrey / eb.benignDecided) * 10000) / 10000 : null;
  return out;
}

const intFlag = (raw, name, def, lo, hi) => {
  const n = raw === undefined ? def : Number(raw);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be an integer ${lo}-${hi}`);
  return n;
};

export async function runPreventionEvalCli({ argv = process.argv, log = console.log, scoreVectors = null, onnxPath = ONNX_PATH } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const v = parsed.values;
  const seeds = (v.seeds ?? DEFAULT_SEEDS).split(',').map(s => s.trim());
  if (seeds.some(s => !/^\d{1,9}$/.test(s))) throw new Error('--seeds must be comma-separated integers');
  const postures = v.posture === undefined || v.posture === 'both' ? [...POSTURES] : [v.posture];
  if (postures.some(p => !POSTURES.includes(p))) throw new Error('--posture must be both, enforced or as_configured');
  const sellers = intFlag(v.sellers, 'sellers', DATASET_DEFAULTS.sellers, 8, 100);
  const minutes = intFlag(v.minutes, 'minutes', DATASET_DEFAULTS.minutes, 10, 240);
  const historyDays = intFlag(v['history-days'], 'history-days', DATASET_DEFAULTS.historyDays, 6, 30);
  const watches = v.watch === undefined ? ['none'] : v.watch === 'both' ? [...WATCH_MODES] : [v.watch];
  if (watches.some(w => !WATCH_MODES.includes(w))) throw new Error('--watch must be none, all or both');
  const boosts = v['campaign-boost'] === undefined ? ['off'] : v['campaign-boost'] === 'both' ? [...CAMPAIGN_BOOST_MODES] : [v['campaign-boost']];
  if (boosts.some(b => !CAMPAIGN_BOOST_MODES.includes(b))) throw new Error('--campaign-boost must be off, on or both');
  const ring = v.ring === true;
  if (v.model !== undefined && v.model !== 'onnx') throw new Error('--model must be onnx (the committed ONNX scored in process; no Triton)');
  const modelMeta = v.model === 'onnx' ? loadModelMeta() : null;
  if (modelMeta) verifyOnnxFile(modelMeta, onnxPath);   // final fix minor 4: the scored file must be the one meta.json describes
  const modelCache = new Map();   // seed -> { probs, vectors }: features never depend on posture, boost or watch, so score once per seed
  const modelFor = async (seed) => {
    if (!modelMeta) return null;
    if (!modelCache.has(seed)) {
      const plan = planFor(seed, { sellers, minutes, historyDays, ...(ring ? { campaigns: ALL_CAMPAIGN_TYPES } : {}) });
      const vecs = await captureVectors(plan, { featureIds: modelMeta.featureIds });
      const probs = await (scoreVectors ?? ((rows) => scoreWithOnnx(rows, { model: onnxPath })))(vecs);
      modelCache.set(seed, { probs, vectors: new Map(vecs.map(x => [x.id, x.vector])) });
    }
    const m = modelCache.get(seed);
    return { meta: modelMeta, backend: benchmarkLookupBackend(m.probs, m.vectors) };
  };
  for (const posture of postures) for (const watch of watches) for (const campaignBoost of boosts) {
    const reports = [];
    for (const seed of seeds.map(Number)) reports.push(await evaluatePrevention({ seed, posture, sellers, minutes, historyDays, watch, campaignBoost, ring, model: await modelFor(seed) }));
    const m = mergeReports(reports);
    log(`ato:evaluate-prevention posture=${posture} seeds=${m.seeds.join(',')} sellers=${sellers} minutes=${minutes} historyDays=${historyDays} watch=${watch} campaignBoost=${campaignBoost} ring=${ring} model=${modelMeta ? 'onnx' : 'none'} (agent review off, $0)`);
    log(`  ${m.events} events, ${m.benignLogins} benign logins`);
    log(`  effective bands (watch=${watch}): benign high ${m.effectiveBands.benignHigh}/${m.effectiveBands.benignDecided} (${m.effectiveBands.benignHighRate}), grey ${m.effectiveBands.benignGrey}/${m.effectiveBands.benignDecided} (${m.effectiveBands.benignGreyRate})`);
    log(`  campaigns (boost=${campaignBoost}): hit events ${m.campaigns.hitEvents} (benign ${m.campaigns.benignHitEvents} on ${m.campaigns.benignHitAccounts} account-seeds, attack ${m.campaigns.attackHitEvents}), detected ${m.campaigns.detected} (attack ${m.campaigns.attackCampaigns}, false ${m.campaigns.falseCampaigns}, mixed ${m.campaigns.mixedCampaigns}), benign members ${m.campaigns.benignMembers}`);
    if (m.byType.takeover_ring) log(`  takeover_ring: stopped before cash-out ${m.byType.takeover_ring.stoppedBeforeCashout}/${m.byType.takeover_ring.withCashout} of ${m.byType.takeover_ring.labels} labels`);
    log(`  actions by policy: ${JSON.stringify(m.actions)}`);
    for (const [t, x] of Object.entries(m.byType)) log(`  ${t}: ${x.labels} labels; stopped before cash-out ${x.stoppedBeforeCashout}/${x.withCashout}; first stop at ${JSON.stringify(x.firstStopStages)}`);
    log(`  account takeover (${Object.keys(m.byType).filter(t => t !== 'credential_stuffing').join(', ')}): stopped before cash-out ${m.accountTakeover.stoppedBeforeCashout}/${m.accountTakeover.withCashout} of ${m.accountTakeover.labels} labels`);
    log(`  attack payouts $${m.attackPayoutUsd}: stopped $${m.stoppedPayoutUsd}, of which held $${m.heldUsd}`);
    log(`  step-up challenges: ${JSON.stringify(m.challenges.total)}; step-up challenges by actor: ${JSON.stringify(m.challenges.byActor)}`);
    log(`  friction: ${m.friction.stepUpsPer1000BenignLogins ?? 'n/a'} step-ups per 1,000 benign logins; ${JSON.stringify(m.friction)}`);
    log(`  would-be friction (any mode): ${m.wouldBe.stepUpsPer1000BenignLogins ?? 'n/a'} step-ups per 1,000 benign logins; ${JSON.stringify(m.wouldBe)}`);
    log(`  benign bank-change action records (would-be, any mode; record counts, not user burden: step-up dedupes per session): ${m.bankChange.benignWithAction}/${m.bankChange.benignEvents} benign BANK_CHANGED events have an action record (${m.bankChange.wouldBeStepUps} step-up records)`);
    log(`  MFA-fatigue push step-up limitation (Task 6 ruling): ${m.mfaFatiguePushStepUp.passed}/${m.mfaFatiguePushStepUp.challenges} push challenges on MFA-fatigue events passed (the victim approves pushes; push step-up does not stop fatigue)`);
    log(`  oracle precision (simulator ground truth, never a gate input): ${JSON.stringify(Object.fromEntries(Object.entries(m.oracle).map(([p, o]) => [p, { ...o, precision: o.actions ? Math.round((o.onAttack / o.actions) * 1000) / 1000 : null }])))}`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPreventionEvalCli().then((code) => process.exit(code)).catch((err) => { console.error(`ato:evaluate-prevention: ${err.message}`); process.exit(1); });
}
