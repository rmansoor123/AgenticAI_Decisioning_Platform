// backend/evaluation/payments/intelligence-eval.js
/**
 * Model + boost evaluation (plan P4 ruling 16; R3). Evaluation-only (may read labels). Per seed, on a private in-memory db:
 *   1. the staging ONNX scores every checkout (onnx-scoring.js): model AUC / AP per pattern vs benign, label detection at the
 *      model's grey / high, benign model grey / high rates by persona;
 *   2. four replays through the REAL ingestion + prevention (private registry, PRIVATE_CONTROLS, OFFLINE_BREAKER): posture
 *      as_configured (shadow) and enforced (actions at block), each with campaign intelligence ON (memory counters + memory
 *      graph + campaign ticks every graph.tickMs of simulated time) and OFF;
 *   3. campaign outcomes: each detected campaign's members (account infra keys under EVAL_SECRET) mapped back to the plan's
 *      accounts and labels: attack / false (majority benign) / mixed, Jaccard against each multi-account attack label, minutes
 *      from the label's first checkout to detection, benign accounts in campaigns by persona.
 * Nothing touches Postgres, Kafka, Redis, Neo4j, Triton or an LLM. A held-out run (1701-1706) is write-once; a run that is
 * incomplete (a skipped or failed prevention step, a failed campaign tick, a vector mismatch) writes nothing.
 * Honesty checks, each making the run incomplete: every scored vector equals the captured one (vectorMismatches); the model
 * answered for every checkout in every replay (modelUnavailable); every pass-1 action record's band equals the band this
 * module recomputes from the stored deterministic score and the hook result with the same core functions (bandMismatches);
 * both postures detect the same campaigns (campaignPostureMismatches; detection reads stored checkouts only).
 * The TS-PAY-MODEL policy is registered in shadow in every replay (as configured), so the model never blends here.
 */
import { mkdirSync, writeFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { queryAllByRun } from '../../agents/core/account-security/fields.js';
import { createKeyedHasher } from '../../agents/core/payment-risk/hashing.js';
import { applyBoost, applyModel } from '../../agents/core/payment-risk/band-raise.js';
import { PAYMENTS_MODEL_POLICY } from '../../services/payments/policies/payments-pack.js';
import { createPaymentsPrevention } from '../../services/payments/prevention.js';
import { sanitizeCampaign } from '../../services/payments/executor.js';
import { ACTIONS_CONFIG } from '../../services/payments/actions-config.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { CHECKOUT_TOPIC } from '../../services/payments/constants.js';
import { PATTERNS } from '../../services/payments/simulator/plan.js';
import { STAGING_DIR, loadModelMeta } from '../../services/payments/model/model-meta.js';
import { scoreFromProbability, modelBandFor } from '../../services/payments/model/model-scorer.js';
import { CAMPAIGN_CONFIG } from '../../services/payments/campaigns/config.js';
import { createVelocityCounters } from '../../services/payments/campaigns/counters.js';
import { IntelligenceHook } from '../../services/payments/campaigns/hook.js';
import { CampaignStore } from '../../services/payments/campaigns/store.js';
import { CampaignService } from '../../services/payments/campaigns/service.js';
import { MemoryCounterStore } from '../shared/memory-counter-store.js';
import { MemoryPayGraph } from './memory-pay-graph.js';
import { replayPaymentsPlan } from './replay.js';
import { planFor } from './datasets.js';
import { onnxLookupScorer } from './onnx-scoring.js';
import { assertPinnedModel } from './benchmark-config.js';
import { privateRegistry, outcomeRow, PRIVATE_CONTROLS, OFFLINE_BREAKER, POSTURES } from './prevention-eval.js';
import { preventionMetrics } from './prevention-metrics.js';
import { OBJECTIVE_PATTERNS } from './calibrate.js';
import { EVAL_SECRET, PAY_DATASET_DEFAULTS, PAY_MODEL_BAND_SEEDS, PAY_INTELLIGENCE_HELD_OUT_SEEDS, PAY_SPENT_HELD_OUT_RANGES, PAY_BENCHMARK_SEEDS, PAY_TRAINING_SPLITS } from './seeds.js';

export const INTELLIGENCE_EVAL_VERSION = 'pay-intelligence-eval-v1';
export const INTELLIGENCE_DISCLOSURES = Object.freeze([
  'simulated_data_only: every checkout, label, persona and issuer result comes from the payments simulator; the numbers measure how separable the simulator\'s own templates are, not real-world performance.',
  'onnx_staging_scored_in_process: the committed staging pay-risk-v1 ONNX (sha256 checked against meta.json) is scored in a local Python onnxruntime process, not by Triton; every scored vector is checked against the captured one (vectorMismatches).',
  'campaign_thresholds_a_priori: the counter and graph thresholds of pay-campaign-v1 were fixed before any evaluation; at most one adjustment round on calibration seeds 1101-1106 is permitted and none has been made.',
  '3ds_counterfactual_label_derived: as in P2, a TS-PAY-3DS challenge the issuer did not run is answered from the issuer simulator\'s response tables selected by the ground-truth label (owner for benign and friendly_fraud, impostor otherwise); blocks resting on it are reported as simulated, not observed.',
  'benign_lookalikes_are_simulator_personas: the benign lookalikes the boost and the campaigns can hit (household, gifter, new_legit, privacy, traveller, ...) are simulator personas with built-in shared infrastructure, not observed customer behaviour.'
]);
export const INTELLIGENCE_LIMITATIONS = Object.freeze([
  'Six seeds: a handful of rings; precision and Jaccard are coarse.',
  'The boost is measured with the P2 rules (pay-actions-v2): a grey checkout below $100 fires nothing, so the boost changes friction only from $100.',
  'The model bands (greyFrom / highFrom) were chosen on the calibration seeds 1101-1106, so model grey / high rates on those seeds are in-sample for the bands; only the held-out run 1701-1706 is out of sample.',
  'TS-PAY-MODEL is in shadow in every replay (as configured): the model is reported beside the rules and never blends here; the blended configuration is the benchmark\'s rules_model.',
  'Campaign ticks run every graph.tickMs of simulated time when a checkout passes the boundary (a tick at T sees checkouts before T only), plus one final tick just after the run\'s last checkout (never before the anchor) for the campaign outcome counts; the final tick cannot boost anything.',
  'A campaign member is an attack account when any of its checkouts belongs to a ground-truth label (any pattern, friendly fraud included); minutes to detection use the first campaign holding any of the label\'s accounts and can be negative when an account was already in a campaign before the label began.'
]);
const REPORT_DIR = fileURLToPath(new URL('./reports/intelligence/', import.meta.url));
export const HELD_OUT_REPORT = path.join(REPORT_DIR, 'pay-intelligence-held-out-1701-1706.json');
export const CALIBRATION_REPORT = path.join(REPORT_DIR, 'pay-intelligence-calibration.json');

const fail = (code, msg) => Object.assign(new Error(msg ?? code), { code });
const r4 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
const usd2 = (x) => Math.round(x * 100) / 100;
const per1000 = (a, b) => (b ? r4((a / b) * 1000) : null);
const rate = (a, b) => (b ? r4(a / b) : null);
const RANK = { low: 0, grey: 1, high: 2, critical: 3 };
const atLeast = (band, min) => RANK[band] >= RANK[min];
const countBy = (xs, key) => { const o = {}; for (const x of xs) { const k = key(x) ?? 'unknown'; o[k] = (o[k] || 0) + 1; } return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))); };

/** Mann-Whitney AUC (ties count one half); null without both classes. */
export function aucOf(pos, neg) {
  if (!pos.length || !neg.length) return null;
  const all = [...pos.map(v => [v, 1]), ...neg.map(v => [v, 0])].sort((a, b) => a[0] - b[0]);
  let rankSumPos = 0;
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j < all.length && all[j][0] === all[i][0]) j++;
    const avg = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) if (all[k][1]) rankSumPos += avg;
    i = j;
  }
  return r4((rankSumPos - (pos.length * (pos.length + 1)) / 2) / (pos.length * neg.length));
}

/** Average precision over distinct score thresholds (descending; tied scores enter together, as scikit-learn); null without
 *  both classes. */
export function averagePrecisionOf(pos, neg) {
  if (!pos.length || !neg.length) return null;
  const all = [...pos.map(v => [v, 1]), ...neg.map(v => [v, 0])].sort((a, b) => b[0] - a[0]);
  let tp = 0; let seen = 0; let prevRecall = 0; let ap = 0;
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j < all.length && all[j][0] === all[i][0]) { tp += all[j][1]; seen++; j++; }
    const recall = tp / pos.length;
    ap += (recall - prevRecall) * (tp / seen);
    prevRecall = recall;
    i = j;
  }
  return r4(ap);
}

/** The episode's campaign intelligence (A8 factory body): memory counters, memory graph, the real hook and CampaignService
 *  on the episode db. null when disabled. */
export function createEpisodeIntelligence({ getDb, enabled }) {
  if (!enabled) return null;
  const hasher = createKeyedHasher(EVAL_SECRET);
  const hook = new IntelligenceHook({ hasher, counters: createVelocityCounters({ store: new MemoryCounterStore(), config: CAMPAIGN_CONFIG }), config: CAMPAIGN_CONFIG });
  const store = new CampaignStore({ getDb });
  const service = new CampaignService({ getDb, hasher, graph: new MemoryPayGraph(), store, config: CAMPAIGN_CONFIG, log: () => {} });
  hook.setCampaigns(service);
  return { hook, service, store };
}

/** onBeforeIngest: one campaign tick whenever a checkout event passes the next tickMs boundary of simulated time; the tick at
 *  boundary T sees committed checkouts before T only (the current event is not yet ingested). A failed tick fails the run. */
export function tickEvery(tickMs, stats = { ticks: 0 }) {
  let next = null;
  return async ({ topic, value, ctx }) => {
    if (!ctx?.service || topic !== CHECKOUT_TOPIC) return;
    const v = typeof value === 'string' ? JSON.parse(value) : value;
    const ts = Date.parse(v?.ts);
    if (!Number.isFinite(ts)) return;
    const boundary = Math.floor(ts / tickMs) * tickMs;
    if (next === null) { next = boundary + tickMs; return; }
    if (ts < next) return;
    const r = await ctx.service.tick({ nowIso: new Date(boundary).toISOString() });
    stats.ticks++;
    if (r?.status !== 'ok') throw fail('intelligence_eval_incomplete', `campaign tick failed: ${r?.code ?? 'unknown'}`);
    next = boundary + tickMs;
  };
}

async function evaluationRegistry(posture) {
  const reg = await privateRegistry(posture);
  await reg.register(PAYMENTS_MODEL_POLICY);   // as configured: shadow (the model never blends in this evaluation)
  return reg;
}

/** The final campaign tick's instant (review M3): after the run's last checkout (a tick at T reads checkouts before T), never
 *  before the anchor; some plans place a checkout a minute or two past the anchor. */
export function finalTickIso(plan) {
  let last = Date.parse(plan.windows.anchor);
  for (const e of plan.events) if (e.topic === CHECKOUT_TOPIC) { const t = Date.parse(e.value?.ts); if (Number.isFinite(t) && t + 1 > last) last = t + 1; }
  return new Date(last).toISOString();
}

/** A8 intelligence factory that records each checkout's hook result (in process) into `hookResults`, so the effective band
 *  can be recomputed from the stored score and the hook result with the same core functions the executor uses. */
export function capturingIntelligence(hookResults) {
  return ({ getDb }) => {
    const ctx = createEpisodeIntelligence({ getDb, enabled: true });
    const inner = ctx.hook;
    const hook = { observe: async (e) => { const r = await inner.observe(e); hookResults.set(e.checkoutId, r); return r; }, status: () => inner.status() };
    return { ...ctx, hook };
  };
}

/** The final campaign tick just after the run's last checkout (outcome counts only; it cannot boost anything), then every
 *  campaign the episode db holds (ACTIVE plus CLOSED since the history start), sorted by id. A failed tick fails the run
 *  (`failCode`). `stats.ticks` counts the tick. */
export async function collectCampaigns({ intelligence, plan, stats, failCode = 'intelligence_eval_incomplete' }) {
  const fin = await intelligence.service.tick({ nowIso: finalTickIso(plan) });
  stats.ticks++;
  if (fin?.status !== 'ok') throw fail(failCode, `campaign tick failed: ${fin?.code ?? 'unknown'}`);
  const byId = new Map();
  for (const c of [...await intelligence.store.listActive(), ...await intelligence.store.listClosedSince(plan.windows.historyFrom)]) byId.set(c.campaignId, c);
  return [...byId.values()].sort((a, b) => a.campaignId.localeCompare(b.campaignId));
}

/** Campaign account truth: { <account infra key>: { attack, persona } }; an account is an attack account when any of its
 *  checkouts belongs to a ground-truth label (any pattern). Keys stay in process. */
export function accountTruth({ plan, hasher, labelOf, personaOf }) {
  const accounts = {};
  for (const e of plan.events) {
    if (e.topic !== CHECKOUT_TOPIC) continue;
    const v = e.value;
    const k = hasher.infraKey('account', v.buyerId);
    accounts[k] = { attack: (accounts[k]?.attack ?? false) || labelOf.has(v.checkoutId), persona: personaOf.get(v.buyerId) ?? null };
  }
  return accounts;
}

/** attack (every member an attack account) | false (majority benign) | mixed, for a campaign's member keys. */
export function classifyCampaign(members, accounts) {
  const atk = members.filter(k => accounts[k]?.attack === true).length;
  if (members.length && atk === members.length) return 'attack';
  if (members.length - atk > members.length / 2) return 'false';
  return 'mixed';
}

/** One row per committed checkout of the episode db (ts order): the outcome row, persona, account key (in process only), the
 *  effective band recomputed from the stored deterministic score + the hook result (+ the stored model result under
 *  `modelMode`, when given) with the core functions, and whether the boost raised it. Counts modelUnavailable and
 *  bandMismatches (a pass-1 action record whose band differs from the recomputed one) in `stats`. `extend(row, ctx)` may add
 *  fields (evaluation-only). Reads exhaustively by run. */
export async function episodeRows({ db, plan, seed, hookResults = null, patternOf, personaOf, hasher, stats, modelMode = null, extend = null }) {
  const checkouts = (await queryAllByRun(db, 'pay_checkouts', plan.runId)).filter(c => c.eventId);
  const scores = new Map((await queryAllByRun(db, 'pay_scores', plan.runId)).map(s => [s.checkoutId, s]));
  const byCheckout = new Map();
  for (const a of await queryAllByRun(db, 'pay_actions', plan.runId)) { if (!byCheckout.has(a.checkoutId)) byCheckout.set(a.checkoutId, []); byCheckout.get(a.checkoutId).push(a); }
  const rows = [];
  for (const c of checkouts.sort((x, y) => x.ts.localeCompare(y.ts) || x.checkoutId.localeCompare(y.checkoutId))) {
    const s = scores.get(c.checkoutId);
    if (s?.model?.status !== 'ok') stats.modelUnavailable++;
    let band = s?.band ?? null;
    let boosted = false;
    const hook = hookResults ? hookResults.get(c.checkoutId) ?? null : null;
    const camp = hook ? sanitizeCampaign(hook) : null;
    if (camp && hook.boost) {
      const b = applyBoost({ band, reasons: [] }, { hits: camp.hits, score: Number.isFinite(s?.value) ? s.value : null, bands: s?.bands ?? null, boost: hook.boost });
      band = b.band;
      boosted = b.boosted;
    }
    let modelWouldRaise = false;
    let modelRaised = false;
    if (modelMode !== null) {
      const m = applyModel({ band, reasons: [] }, { model: s?.model ?? null, mode: modelMode });
      band = m.band;
      modelWouldRaise = m.wouldRaise;
      modelRaised = m.raised;
    }
    const actions = (byCheckout.get(c.checkoutId) || []).sort((x, y) => x.policyId.localeCompare(y.policyId));
    for (const a of actions) if (a.basis === 'deterministic' && a.band !== band) stats.bandMismatches++;
    const pattern = patternOf.get(c.checkoutId) ?? null;
    const row = { ...outcomeRow({ checkout: c, actions, pattern, seed }), persona: personaOf.get(c.buyerId) ?? null, accountKey: hasher.infraKey('account', c.buyerId), band, boosted, ...(modelMode !== null ? { modelWouldRaise, modelRaised } : {}) };
    rows.push(extend ? extend(row, { checkout: c, score: s ?? null, actions }) : row);
  }
  return rows;
}

/** One replay of the plan: posture x intelligence on / off. Rows carry the outcome, the effective band recomputed here, the
 *  persona and the account key (in process only). */
async function replayOnce({ plan, fixture, seed, posture, on, scorer, personaOf, hasher, patternOf, stats }) {
  const registry = await evaluationRegistry(posture);
  const hookResults = new Map();
  const res = await replayPaymentsPlan({
    plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, model: scorer,
    intelligence: on ? capturingIntelligence(hookResults) : null, onBeforeIngest: on ? tickEvery(CAMPAIGN_CONFIG.graph.tickMs, stats) : null,
    prevention: ({ getDb: g, clock }) => createPaymentsPrevention({ getDb: g, getRegistry: () => registry, getControls: () => PRIVATE_CONTROLS, getAudit: () => null, reviewer: null, config: ACTIONS_CONFIG, clock, log: () => {}, breaker: OFFLINE_BREAKER })
  });
  const campaigns = on ? await collectCampaigns({ intelligence: res.intelligence, plan, stats }) : [];
  const rows = await episodeRows({ db: res.getDb(), plan, seed, hookResults: on ? hookResults : null, patternOf, personaOf, hasher, stats });
  return { rows, campaigns };
}

/** One seed: model rows, campaign truth and the four replays (internal shape; keys stay in process, the metrics are counts). */
export async function runIntelligenceEpisode({ seed, dataset = {} }) {
  const { plan, fixture } = planFor(seed, dataset);
  const meta = loadModelMeta(STAGING_DIR);
  const { scorer, stats: vstats, probs } = await onnxLookupScorer({ plan, fixture, meta });
  const hasher = createKeyedHasher(EVAL_SECRET);
  const labelOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l])));
  const patternOf = new Map([...labelOf].map(([id, l]) => [id, l.pattern]));
  const personaOf = new Map(plan.actors.map(a => [a.buyerId, a.persona]));
  const checkoutEvents = plan.events.filter(e => e.topic === CHECKOUT_TOPIC).map(e => e.value);
  const buyerOf = new Map(checkoutEvents.map(v => [v.checkoutId, v.buyerId]));
  const tsOf = new Map(checkoutEvents.map(v => [v.checkoutId, v.ts]));
  const model = [...probs].map(([id, p]) => {
    const l = labelOf.get(id) ?? null;
    const value = scoreFromProbability(p);
    return { pattern: l?.pattern ?? null, labelId: l ? `${seed}:${l.labelId}` : null, persona: personaOf.get(buyerOf.get(id)) ?? null, p, value, band: modelBandFor(value, meta.bands) };
  });
  // Campaign truth: an account is an attack account when any of its checkouts carries a label (any pattern).
  const accounts = accountTruth({ plan, hasher, labelOf, personaOf });
  const attackLabels = plan.labels.map(l => {
    const keys = [...new Set(l.checkoutIds.map(id => buyerOf.get(id)).filter(Boolean).map(b => hasher.infraKey('account', b)))];
    const firstTs = l.checkoutIds.map(id => tsOf.get(id)).filter(Boolean).sort()[0] ?? null;
    return { pattern: l.pattern, accounts: keys, firstTs };
  }).filter(l => l.accounts.length >= 2);
  const stats = { ticks: 0, bandMismatches: 0, modelUnavailable: 0 };
  const replays = {};
  const campaignSets = {};
  for (const posture of POSTURES) {
    replays[posture] = {};
    for (const on of [false, true]) {
      const r = await replayOnce({ plan, fixture, seed, posture, on, scorer, personaOf, hasher, patternOf, stats });
      replays[posture][on ? 'on' : 'off'] = { rows: r.rows };
      if (on) campaignSets[posture] = r.campaigns;
    }
  }
  const ids = (cs) => JSON.stringify(cs.map(c => c.campaignId));
  const campaignPostureMismatches = ids(campaignSets.as_configured) === ids(campaignSets.enforced) ? 0 : 1;
  return {
    seed, skipped: plan.skipped.map(x => `${seed}:${x.pattern}:${x.reason}`), labels: plan.labels.length,
    vectorsChecked: vstats.checked, vectorMismatches: vstats.vectorMismatches, bandMismatches: stats.bandMismatches, modelUnavailable: stats.modelUnavailable,
    campaignPostureMismatches, ticks: stats.ticks, model,
    campaigns: campaignSets.as_configured.map(c => ({ members: (c.members || []).map(m => m.key), detectedAt: c.detectedAt ?? null })),
    accounts, attackLabels, replays
  };
}

function modelSection(episodes) {
  const rows = episodes.flatMap(e => e.model);
  const benign = rows.filter(r => r.pattern === null);
  const negP = benign.map(r => r.p);
  const objective = rows.filter(r => OBJECTIVE_PATTERNS.includes(r.pattern));
  const perPattern = {};
  for (const p of PATTERNS) {
    const xs = rows.filter(r => r.pattern === p);
    const labels = new Map();
    for (const r of xs) labels.set(r.labelId, (labels.get(r.labelId) ?? []).concat(r.band));
    const detected = (min) => rate([...labels.values()].filter(bs => bs.some(b => atLeast(b, min))).length, labels.size);
    perPattern[p] = { checkouts: xs.length, labels: labels.size, auc: aucOf(xs.map(r => r.p), negP), ap: averagePrecisionOf(xs.map(r => r.p), negP), labelDetectedGrey: detected('grey'), labelDetectedHigh: detected('high') };
  }
  const byPersona = {};
  for (const [persona, xs] of Object.entries(Object.groupBy(benign, r => r.persona ?? 'unknown')).sort(([a], [b]) => a.localeCompare(b))) {
    byPersona[persona] = { checkouts: xs.length, greyRate: rate(xs.filter(r => r.band === 'grey').length, xs.length), highRate: rate(xs.filter(r => r.band === 'high').length, xs.length) };
  }
  return {
    checkouts: rows.length, benign: benign.length, positives: objective.length, positivePatterns: [...OBJECTIVE_PATTERNS],
    auc: aucOf(objective.map(r => r.p), negP), ap: averagePrecisionOf(objective.map(r => r.p), negP), perPattern,
    benignGreyRate: rate(benign.filter(r => r.band === 'grey').length, benign.length), benignHighRate: rate(benign.filter(r => r.band === 'high').length, benign.length),
    benignByPersona: byPersona,
    vectorsChecked: episodes.reduce((s, e) => s + (e.vectorsChecked || 0), 0), vectorMismatches: episodes.reduce((s, e) => s + (e.vectorMismatches || 0), 0),
    modelUnavailable: episodes.reduce((s, e) => s + (e.modelUnavailable || 0), 0)
  };
}

function campaignSection(episodes) {
  let attack = 0; let falseCampaigns = 0; let mixed = 0; let detected = 0;
  const benignAccounts = new Map();
  const perLabel = [];
  for (const e of episodes) {
    for (const c of e.campaigns) {
      detected++;
      const members = c.members || [];
      const kind = classifyCampaign(members, e.accounts);
      if (kind === 'attack') attack++;
      else if (kind === 'false') falseCampaigns++;
      else mixed++;
      for (const k of members) if (e.accounts[k]?.attack !== true) benignAccounts.set(`${e.seed}|${k}`, e.accounts[k]?.persona ?? null);
    }
    for (const l of e.attackLabels) {
      const L = new Set(l.accounts);
      let best = 0; let first = null;
      for (const c of e.campaigns) {
        const C = new Set(c.members || []);
        const inter = [...L].filter(k => C.has(k)).length;
        if (!inter) continue;
        const j = inter / new Set([...L, ...C]).size;
        if (j > best) best = j;
        if (c.detectedAt && (first === null || c.detectedAt < first)) first = c.detectedAt;
      }
      perLabel.push({ pattern: l.pattern, accounts: L.size, jaccard: r4(best), minutesToDetect: first && l.firstTs ? Math.round(((Date.parse(first) - Date.parse(l.firstTs)) / 60000) * 10) / 10 : null });
    }
  }
  return {
    detected, attack, falseCampaigns, mixed, precision: rate(attack, detected), perLabel,
    benignAccountsInCampaignsByPersona: countBy([...benignAccounts.values()], x => x),
    ticks: episodes.reduce((s, e) => s + (e.ticks || 0), 0)
  };
}

function boostSummary(rows) {
  const m = preventionMetrics(rows);
  const benign = rows.filter(r => r.pattern === null);
  return {
    checkouts: rows.length, benign: benign.length,
    benignGrey: benign.filter(r => r.band === 'grey').length, benignGreyPer1000: per1000(benign.filter(r => r.band === 'grey').length, benign.length),
    benignHighPlus: benign.filter(r => atLeast(r.band, 'high')).length,
    benignThreeDs: benign.filter(r => r.challengeRequired).length, benignThreeDsPer1000: per1000(benign.filter(r => r.challengeRequired).length, benign.length),
    boostedCheckouts: rows.filter(r => r.boosted).length, benignBoosted: benign.filter(r => r.boosted).length, fraudBoosted: rows.filter(r => r.boosted && r.pattern !== null).length,
    fraudBlockedUsd: m.fraud.blockedUsd, fraudBlockedObservedUsd: m.fraud.blockedObservedUsd, fraudBlockedSimulatedUsd: m.fraud.blockedSimulatedUsd,
    fraudReviewUsd: m.fraud.reviewUsd, falseDeclines: m.benign.falseDeclines, falseDeclinesPer1000: m.benign.falseDeclinesPer1000, falseDeclineUsd: m.benign.falseDeclineUsd,
    benignChallengesPer1000: m.benign.challengesPer1000, benignNetNewChallengesPer1000: m.benign.netNewPer1000, benignChallengeFailures: m.benign.challengeFailures,
    reviews: m.reviewLoad.total, benignReviews: m.benign.reviews
  };
}

function boostSection(episodes) {
  const pool = (posture, mode) => episodes.flatMap(e => e.replays[posture][mode].rows);
  const pair = (s, k) => ({ off: s.off[k], on: s.on[k] });
  const out = {};
  for (const posture of POSTURES) {
    const s = { off: boostSummary(pool(posture, 'off')), on: boostSummary(pool(posture, 'on')) };
    if (posture === 'as_configured') {
      const boostedBenign = pool(posture, 'on').filter(r => r.pattern === null && r.boosted);
      const byPersona = {};
      for (const [persona, xs] of Object.entries(Object.groupBy(boostedBenign, r => r.persona ?? 'unknown')).sort(([a], [b]) => a.localeCompare(b))) byPersona[persona] = { checkouts: xs.length, accounts: new Set(xs.map(r => r.accountKey)).size };
      out.asConfigured = { ...s, benignGreyPer1000: pair(s, 'benignGreyPer1000'), benignThreeDsPer1000: pair(s, 'benignThreeDsPer1000'), benignBoostedByPersona: byPersona };
    } else {
      out.enforced = { ...s, fraudBlockedUsd: { off: usd2(s.off.fraudBlockedUsd), on: usd2(s.on.fraudBlockedUsd) }, falseDeclines: pair(s, 'falseDeclines'), benignChallengesPer1000: pair(s, 'benignChallengesPer1000') };
    }
  }
  out.bandMismatches = episodes.reduce((n, e) => n + (e.bandMismatches || 0), 0);
  return out;
}

/** The report body from episodes (pure): model, campaigns and boost sections; counts, codes and rates only. */
export function intelligenceMetrics(episodes) {
  return { model: modelSection(episodes), campaigns: campaignSection(episodes), boost: boostSection(episodes) };
}

const TRAINING_SEEDS = Object.values(PAY_TRAINING_SPLITS).flatMap(s => s.seeds);

/** Refuses (seed_not_allowed) any seed already spent, a benchmark seed, a training world, and a held-out seed outside
 *  heldOut; heldOut runs exactly PAY_INTELLIGENCE_HELD_OUT_SEEDS. */
export function resolveSeeds({ seeds = null, heldOut = false }) {
  if (heldOut) {
    if (seeds !== null && JSON.stringify([...seeds]) !== JSON.stringify([...PAY_INTELLIGENCE_HELD_OUT_SEEDS])) throw fail('seed_not_allowed', 'the held-out run uses exactly the seeds 1701-1706');
    return [...PAY_INTELLIGENCE_HELD_OUT_SEEDS];
  }
  const list = seeds === null ? [...PAY_MODEL_BAND_SEEDS] : [...seeds];
  if (!list.length || !list.every(s => Number.isInteger(s) && s >= 0 && s <= 9999)) throw fail('seed_not_allowed', 'seeds must be integers 0-9999');
  for (const s of list) {
    if (PAY_SPENT_HELD_OUT_RANGES.includes(s)) throw fail('seed_not_allowed', `seed ${s} belongs to a spent range`);
    if (PAY_BENCHMARK_SEEDS.includes(s)) throw fail('seed_not_allowed', `seed ${s} is a benchmark seed`);
    if (TRAINING_SEEDS.includes(s)) throw fail('seed_not_allowed', `seed ${s} is a model training world`);
    if (PAY_INTELLIGENCE_HELD_OUT_SEEDS.includes(s)) throw fail('seed_not_allowed', `seed ${s} is held out (use --held-out, once)`);
  }
  return list;
}

/** heldOut (review M1, mirroring A10): refuses before anything runs when the held-out report exists (held_out_spent) or when a
 *  dataset override is passed (held_out_dataset: the seeds are spent on the default-size worlds only), and a complete held-out
 *  run is written (write-once) INSIDE this function before it returns, so no caller can see held-out numbers unspent.
 *  It also refuses model_sha_mismatch before any work when the loaded model differs from the benchmark's pinned sha256 (final
 *  review M1: the same pin and check as runBenchmark). `reportFile`, `episode` and `loadMeta` are injectable for tests only. */
export async function runIntelligenceEvaluation({ seeds = null, heldOut = false, dataset = {}, log = () => {}, reportFile = HELD_OUT_REPORT, episode = runIntelligenceEpisode, loadMeta = () => loadModelMeta(STAGING_DIR) } = {}) {
  const list = resolveSeeds({ seeds, heldOut });
  if (heldOut) {
    if (existsSync(reportFile)) throw fail('held_out_spent', 'held_out_spent: the held-out report already exists');
    if (dataset && typeof dataset === 'object' && Object.keys(dataset).length) throw fail('held_out_dataset', 'held_out_dataset: the held-out run uses the default dataset only');
  }
  const meta = loadMeta();
  // Final review M1: the held-out seeds are spent on the ONE pinned model (the benchmark's pin and check), before any work.
  if (heldOut) assertPinnedModel(meta);
  const episodes = [];
  for (const seed of list) {
    const t0 = Date.now();
    episodes.push(await episode({ seed, dataset }));
    log(`[intelligence] seed ${seed} done in ${Math.round((Date.now() - t0) / 1000)} s`);
  }
  const body = intelligenceMetrics(episodes);
  const campaignPostureMismatches = episodes.reduce((n, e) => n + e.campaignPostureMismatches, 0);
  const complete = body.model.vectorMismatches === 0 && body.model.modelUnavailable === 0 && body.boost.bandMismatches === 0 && campaignPostureMismatches === 0;
  const report = {
    version: INTELLIGENCE_EVAL_VERSION, seeds: list, heldOut: heldOut === true, complete,
    dataset: { ...PAY_DATASET_DEFAULTS, ...dataset }, modelSha256: meta.sha256, modelBands: { ...meta.bands },
    campaignConfigVersion: CAMPAIGN_CONFIG.version, actionsVersion: ACTIONS_CONFIG.version, weightsVersion: PAYMENTS_WEIGHTS.version,
    checks: { vectorMismatches: body.model.vectorMismatches, modelUnavailable: body.model.modelUnavailable, bandMismatches: body.boost.bandMismatches, campaignPostureMismatches },
    skipped: episodes.flatMap(e => e.skipped), labels: episodes.reduce((n, e) => n + e.labels, 0),
    ...body, disclosures: [...INTELLIGENCE_DISCLOSURES], limitations: [...INTELLIGENCE_LIMITATIONS]
  };
  if (heldOut && complete) report.writtenTo = path.basename(writeIntelligenceReport(report, { heldOut: true, file: reportFile }));
  return report;
}

/** Writes a complete report (JSON + newline). A held-out report is write-once (held_out_spent); an incomplete one never lands. */
export function writeIntelligenceReport(report, { heldOut = false, file = heldOut ? HELD_OUT_REPORT : CALIBRATION_REPORT } = {}) {
  if (!report?.complete) throw fail('intelligence_eval_incomplete', 'intelligence_eval_incomplete: an incomplete run writes nothing');
  if (heldOut && existsSync(file)) throw fail('held_out_spent', 'held_out_spent: the held-out report already exists');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: heldOut ? 'wx' : 'w' });
  return file;
}
