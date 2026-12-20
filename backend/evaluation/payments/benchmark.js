// backend/evaluation/payments/benchmark.js
/**
 * Isolated payments benchmark (spec §8; plan P4 rulings 17-19; R5). For each configuration and seed: a fresh plan on a private
 * in-memory db, the REAL ingestion + prevention (private registry at the enforced posture, PRIVATE_CONTROLS, OFFLINE_BREAKER,
 * the P2 3-D Secure counterfactual), the staging ONNX scored in process (shadow unless TS-PAY-MODEL is at block), campaign
 * intelligence on a memory counter store and a memory graph (off in rules_no_campaign), and in the paid configurations a
 * sandboxed grey-zone agent behind a hard, durable cap. Chargebacks of authorized checkouts go through the REAL P3 dispute
 * pipeline (submit_manual, simulated issuer). Nothing reads or writes Postgres, Kafka, Redis, Neo4j or Triton; the paid path
 * talks only to the LLM provider through the capped client. Reports carry counts, rates and versions only, are written only
 * by a complete run on the benchmark seeds, and only once per configuration.
 *
 * Held-out guards live HERE, not only in the CLI (Task 9 review lesson; A10): a benchmark seed is refused unless the run
 * writes (held_out_requires_write); a writing run needs exactly the seeds 1801-1806 and the frozen dataset, and refuses any
 * configuration whose report exists (held_out_spent) before anything runs. A complete writing run writes each configuration's
 * report inside this module before returning it. An incomplete episode (vector mismatch, model unavailable, a dispute episode
 * that is not complete, a reviewer that never went idle, a prevention gap) or a cap breach throws: no report, no metrics.
 * Free configurations never construct a cap and never import the LLM modules (dynamic imports on the paid path only).
 */
import { writeFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';
import { planFor } from './datasets.js';
import { replayPaymentsPlan, assertPreventionComplete, REPLAY_PREVENTION_TIMEOUT_MS } from './replay.js';
import { privateRegistry, outcomeRow, PRIVATE_CONTROLS, OFFLINE_BREAKER, PREVENTION_DISCLOSURES } from './prevention-eval.js';
import { preventionMetrics } from './prevention-metrics.js';
import { runDisputeEpisode, assertEpisodeComplete } from './dispute-eval.js';
import { onnxLookupScorer } from './onnx-scoring.js';
import { createEpisodeIntelligence, tickEvery, finalTickIso } from './intelligence-eval.js';
import { FileUsdCap, RUN_CAP_USD, PAID_LEDGER_PATH } from './paid-ledger.js';
import { EVAL_SECRET, PAY_BENCHMARK_SEEDS, PAY_SPENT_HELD_OUT_RANGES, PAY_INTELLIGENCE_HELD_OUT_SEEDS, PAY_TRAINING_SPLITS, PAY_DATASET_DEFAULTS } from './seeds.js';
import { createKeyedHasher } from '../../agents/core/payment-risk/hashing.js';
import { FEATURES_VERSION } from '../../agents/core/payment-risk/features.js';
import { createPaymentsPrevention } from '../../services/payments/prevention.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { PAYMENTS_MODEL_POLICY } from '../../services/payments/policies/payments-pack.js';
import { ACTIONS_CONFIG } from '../../services/payments/actions-config.js';
import { CAMPAIGN_CONFIG } from '../../services/payments/campaigns/config.js';
import { PATTERNS } from '../../services/payments/simulator/plan.js';
import { CHECKOUT_TOPIC } from '../../services/payments/constants.js';
import { loadModelMeta, STAGING_DIR } from '../../services/payments/model/model-meta.js';
import { queryAllByRun } from '../../agents/core/account-security/fields.js';

export const BENCHMARK_VERSION = 'pay-benchmark-v1';
const err = (code, m = code) => Object.assign(new Error(m), { code });

/** The frozen configuration, validated against the code it freezes (a drifted version refuses to load). */
export function validateBenchmarkConfig(c) {
  const bad = (why) => err('benchmark_config_invalid', `benchmark_config_invalid: ${why}`);
  if (c?.version !== BENCHMARK_VERSION) throw bad('version');
  if (JSON.stringify(c.seeds) !== JSON.stringify([...PAY_BENCHMARK_SEEDS])) throw bad('seeds');
  if (JSON.stringify(c.dataset) !== JSON.stringify({ ...PAY_DATASET_DEFAULTS })) throw bad('dataset');
  const f = c.frozen || {};
  if (f.weightsVersion !== PAYMENTS_WEIGHTS.version || f.actionsVersion !== ACTIONS_CONFIG.version || f.campaignVersion !== CAMPAIGN_CONFIG.version || f.featuresVersion !== FEATURES_VERSION) throw bad('frozen_versions');
  if (c.analystPolicy !== 'submit_manual') throw bad('analyst_policy');
  if (!Array.isArray(c.networkThresholds) || !c.networkThresholds.length || !c.networkThresholds.every(t => t.verification === 'unverified' && typeof t.note === 'string')) throw bad('network_thresholds');
  return c;
}
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };
export const BENCHMARK_CONFIG = deepFreeze(validateBenchmarkConfig(JSON.parse(readFileSync(new URL('./config/pay-benchmark-v1.json', import.meta.url), 'utf8'))));
export const CONFIGS = Object.freeze(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all']);
export const FREE_CONFIGS = Object.freeze(['rules', 'rules_no_campaign', 'rules_model']);
export const PAID_CONFIGS = Object.freeze(['rules_agent', 'all']);
export const BENCHMARK_REVIEW = Object.freeze({ maxPerRun: 8, maxPerHour: 100, callsPerMinute: 30, queueMax: 50 });
export const PARITY_TOLERANCE = 1e-5;
const SETUP = Object.freeze({
  rules: { model: 'shadow', campaigns: true, agent: false }, rules_no_campaign: { model: 'shadow', campaigns: false, agent: false },
  rules_model: { model: 'block', campaigns: true, agent: false }, rules_agent: { model: 'shadow', campaigns: true, agent: true }, all: { model: 'block', campaigns: true, agent: true }
});
const REPORT_DIR = fileURLToPath(new URL('./reports/benchmark/', import.meta.url));
export const reportPathFor = (config) => path.join(REPORT_DIR, `pay-benchmark-${config}-1801-1806.json`);
const NEVER = new Set([...PAY_SPENT_HELD_OUT_RANGES, ...PAY_INTELLIGENCE_HELD_OUT_SEEDS, ...Object.values(PAY_TRAINING_SPLITS).flatMap(s => s.seeds)]);
const IDLE_POLL_MS = 250;
const MODEL_CARD_URL = new URL('model_card.json', STAGING_DIR);

const r4 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
const r6 = (x) => Math.round((Number(x) || 0) * 1e6) / 1e6;
const usd2 = (x) => Math.round((Number(x) || 0) * 100) / 100;
const rate = (a, b) => (b ? r4(a / b) : null);
const sum = (xs, f) => xs.reduce((n, x) => n + (Number(f(x)) || 0), 0);
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
const codeOf = (d) => String(d).split(':')[0];

export const BENCHMARK_DISCLOSURES = Object.freeze([...PREVENTION_DISCLOSURES.map(codeOf), 'simulated_data_only', 'issuer_decisions_simulated', 'agent_escalated_by_platform_calibrator_pol_004']);
const BENCHMARK_LIMITATIONS = Object.freeze([
  'Six seeds; per-pattern detection counts are small.',
  'The grey-zone agent reviews at most 8 grey checkouts per seed (cost cap): agent rows measure a sample, not every grey checkout.',
  'The chargeback rate counts the simulator\'s coverage-floor chargebacks (one forced legitimate chargeback per missing reason category); rateNatural excludes them.'
]);

/** Model card limitations (every entry, copied from the staging card) then the benchmark's own. */
export function benchmarkLimitations(readCard = () => JSON.parse(readFileSync(MODEL_CARD_URL, 'utf8'))) {
  let card = [];
  try { const c = readCard(); card = Array.isArray(c?.limitations) ? c.limitations.filter(x => typeof x === 'string') : []; } catch { card = []; }
  return [...card, ...BENCHMARK_LIMITATIONS];
}

// ---------------------------------------------------------------------------------------------------------------- paid path

/** Paid path (controller only; ruling 19): a fresh PaymentsGreyReviewAgent on a fresh LLMClient whose every provider attempt
 *  goes through the durable cap, inside the MarketDojo sandbox (private cost tracker, inert memory / KB / loggers), with the
 *  seven bounded tools re-attached (they read only the in-memory review context), behind a PaymentsGreyReviewer with an
 *  in-memory SafetyBudget and the benchmark limits. The judge is the production grey-review judge (A22: switched off, no
 *  LLM call), exactly as loadGreyReviewAgent does. */
export async function createBenchmarkReviewer({ getDb, cap, llmClient = null, onStop = () => {} }) {
  if (!cap || typeof cap.fits !== 'function' || typeof cap.record !== 'function') throw err('cap_required', 'the paid agent path needs the durable USD cap');
  const [{ LLMClient }, { capLlmClient }, { createBenchCostTracker }, sandbox, { PaymentsGreyReviewAgent }, { boundedTools }, reviewMod, { buildReviewContext }, { SafetyBudget }, { SafetyRateLimiter }, { CheckoutStore, ScoreStore }, { modelPricing }, { REVIEW_AGENT_ID }] = await Promise.all([
    import('../../agents/core/llm-client.js'), import('../safety/benchmarks/capped-llm.js'), import('../safety/benchmarks/defense-runtime.js'),
    import('../safety/benchmarks/marketdojo/sandbox.js'), import('../../services/payments/agent/grey-review-agent.js'), import('../../services/payments/agent/bounded-tools.js'),
    import('../../services/payments/review.js'), import('../../services/payments/agent/review-context.js'), import('../../agents/core/safety/budget.js'),
    import('../../agents/core/safety/llm-rate-limiter.js'), import('../../services/payments/stores.js'), import('../../agents/core/cost-tracker.js'), import('../../services/payments/constants.js')
  ]);
  const llm = llmClient ?? new LLMClient({ agentId: REVIEW_AGENT_ID });   // fresh: the shared singleton is never capped here
  if (!llm?.enabled) throw err('agent_llm_disabled', 'the agent configurations need a real LLM (USE_LLM=true and a provider key): the no-LLM fallback is not the agent');
  if (!modelPricing(llm.model)) throw err('agent_llm_unpriced', 'the agent model has no price: the hard cap needs real prices');
  let reviewer = null;
  const capped = capLlmClient(llm, cap, { onStop: (r) => { onStop(r); void reviewer?.stop({ timeoutMs: 0 }); } });
  const costTracker = createBenchCostTracker();
  const agent = new PaymentsGreyReviewAgent();
  sandbox.sandboxAgent(agent, { tools: {}, memory: [], kb: [] }, { llmClient: llm, costTracker });
  // sandboxAgent replaced every handler with a fixture; the bounded tools read only the in-memory review context.
  for (const [name, description, handler] of boundedTools()) agent.tools.set(name, { ...(agent.tools.get(name) || { name, description }), handler });
  agent.agentJudge = reviewMod.GREY_REVIEW_JUDGE;   // A22 (production parity): no judge LLM call on a grey review
  const checkouts = new CheckoutStore({ getDb });
  const scores = new ScoreStore({ getDb });
  reviewer = new reviewMod.PaymentsGreyReviewer({
    getAgent: () => agent,
    budget: new SafetyBudget({ dailyCapUsd: cap.maxUsd, redisProvider: () => null, keyPrefix: 'bench:payments_review' }),
    limiter: new SafetyRateLimiter({ perMinute: BENCHMARK_REVIEW.callsPerMinute }),
    costProbe: () => costTracker.getAgentCost(REVIEW_AGENT_ID)?.totalCostUsd ?? 0,
    enabled: true,
    config: { ...reviewMod.REVIEW_DEFAULTS, ...BENCHMARK_REVIEW, lateReconcileMs: 0, dailyBudgetUsd: cap.maxUsd },
    buildContext: (job) => buildReviewContext({ checkouts, scores, checkoutId: job.checkoutId, raw: job.raw }),
    log: () => {}
  });
  const status = reviewer.status.bind(reviewer);
  reviewer.status = () => ({ ...status(), capRefused: capped.stats.refused, capAttempts: capped.stats.attempts });
  reviewer.restoreLlm = () => capped.restore();
  return reviewer;
}

/** Defence in depth (ATO-4 evaluation/ato/benchmark.js:357-379): any helper reaching the process's shared LLM client (or the
 *  shared judge's) during a paid run is under the same cap, records cost on a private tracker and skips PromptLayer.
 *  Returns the undo functions (restored in finally). */
export async function capSharedClients(cap, onStop = () => {}) {
  const [{ getLLMClient }, { getAgentJudge }, { capLlmClient }, { createBenchCostTracker }] = await Promise.all([
    import('../../agents/core/llm-client.js'), import('../../agents/core/agent-judge.js'),
    import('../safety/benchmarks/capped-llm.js'), import('../safety/benchmarks/defense-runtime.js')
  ]);
  const undo = [];
  const tracker = createBenchCostTracker();
  for (const client of new Set([getLLMClient(), getAgentJudge()?.llmClient].filter(c => c?.enabled))) {
    undo.push(capLlmClient(client, cap, { onStop }).restore);
    const saved = ['costTracker', 'promptTracking'].map(k => [k, Object.hasOwn(client, k), client[k]]);
    client.costTracker = tracker;
    client.promptTracking = false;
    undo.push(() => { for (const [k, had, v] of saved) { if (had) client[k] = v; else delete client[k]; } });
  }
  return undo;
}

/** The reviewer as prevention sees it, plus the settle callbacks it fired (onReviewSettled is not tracked by the pipeline,
 *  so the episode waits for them explicitly before the final drain). */
function trackSettles(reviewer) {
  const settles = new Set();
  return {
    settles,
    reviewer: {
      enqueue: (job, cb) => reviewer.enqueue(job, (review) => {
        let p;
        try { p = Promise.resolve(cb(review)); } catch (e) { p = Promise.reject(e); }
        settles.add(p);
        p.then(() => settles.delete(p), () => settles.delete(p));
        return p;
      }),
      status: () => reviewer.status(),
      stop: (o) => reviewer.stop(o)
    }
  };
}

async function waitForReviews({ reviewer, settles, timeoutMs = REPLAY_PREVENTION_TIMEOUT_MS }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = reviewer.status();
    if ((st.queued ?? 0) === 0 && (st.inFlight ?? 0) === 0) break;
    if (Date.now() >= deadline) throw err('benchmark_incomplete', 'benchmark_incomplete: the reviewer did not go idle');
    await sleep(IDLE_POLL_MS);
  }
  while (settles.size) {
    if (Date.now() >= deadline) throw err('benchmark_incomplete', 'benchmark_incomplete: review results did not settle');
    await Promise.race([Promise.allSettled([...settles]), sleep(IDLE_POLL_MS)]);
  }
}

// ------------------------------------------------------------------------------------------------------------------ episode

/** Campaign truth: an account is an attack account when any of its checkouts carries a label (any pattern; Task 9 rule). */
function campaignCounts(campaigns, accountAttack) {
  let attack = 0; let falseCampaigns = 0; let mixed = 0;
  for (const c of campaigns) {
    const members = (c.members || []).map(m => m.key);
    const atk = members.filter(k => accountAttack.get(k) === true).length;
    if (members.length && atk === members.length) attack++;
    else if (members.length - atk > members.length / 2) falseCampaigns++;
    else mixed++;
  }
  return { detected: campaigns.length, attack, falseCampaigns, mixed };
}

/** One configuration on one seed (internal shape: counts, codes and booleans; ids stay in process). Throws
 *  usd_cap_reached when the cap refused anything, benchmark_incomplete on an honesty-check failure. */
export async function runBenchmarkEpisode({ seed, config, dataset = {}, meta, cap = null, onStop = () => {}, stopped = () => false, deps = {} }) {
  const setup = SETUP[config];
  if (!setup) throw err('unknown_config', `unknown configuration ${config}`);
  if (setup.agent && !cap) throw err('cap_required', 'the paid agent path needs the durable USD cap');
  const createReviewer = deps.createReviewer ?? createBenchmarkReviewer;
  const { plan, fixture } = planFor(seed, dataset);
  const { scorer, stats: modelStats } = await onnxLookupScorer({ plan, fixture, meta, ...(deps.python ? { python: deps.python } : {}) });
  const registry = await privateRegistry('enforced');
  await registry.register({ ...PAYMENTS_MODEL_POLICY, mode: setup.model });

  let episodeGetDb = null;
  const lateGetDb = () => { if (!episodeGetDb) throw err('episode_db_not_ready'); return episodeGetDb(); };
  let reviewer = null;
  let tracked = null;
  if (setup.agent) {
    reviewer = await createReviewer({ getDb: lateGetDb, cap, onStop });
    tracked = trackSettles(reviewer);
  }
  const tickStats = { ticks: 0 };
  let pipeline = null;
  try {
    const res = await replayPaymentsPlan({
      plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, model: scorer,
      intelligence: setup.campaigns ? ({ getDb }) => createEpisodeIntelligence({ getDb, enabled: true }) : null,
      onBeforeIngest: setup.campaigns ? tickEvery(CAMPAIGN_CONFIG.graph.tickMs, tickStats) : null,
      prevention: ({ getDb, clock }) => {
        episodeGetDb = getDb;
        pipeline = createPaymentsPrevention({ getDb, getRegistry: () => registry, getControls: () => PRIVATE_CONTROLS, getAudit: () => null, reviewer: tracked?.reviewer ?? null, config: ACTIONS_CONFIG, clock, log: () => {}, breaker: OFFLINE_BREAKER });
        return pipeline;
      }
    });
    if (stopped()) throw err('usd_cap_reached', 'usd_cap_reached: the cap refused a paid call; run stopped, no report written');
    if (tracked) {
      await waitForReviews({ reviewer: tracked.reviewer, settles: tracked.settles });
      if ((await pipeline.drain({ timeoutMs: REPLAY_PREVENTION_TIMEOUT_MS })) === 'timeout') throw err('benchmark_incomplete', 'benchmark_incomplete: prevention drain timed out after the reviews');
      if (stopped()) throw err('usd_cap_reached', 'usd_cap_reached: the cap refused a paid call; run stopped, no report written');
      assertPreventionComplete({ runId: plan.runId, prevention: pipeline, ingestion: res.ingestion });
    }
    const db = res.getDb();

    // Campaigns: one final tick just after the last checkout (outcome counts only; it cannot boost anything).
    let campaigns = null;
    if (setup.campaigns) {
      const fin = await res.intelligence.service.tick({ nowIso: finalTickIso(plan) });
      tickStats.ticks++;
      if (fin?.status !== 'ok') throw err('benchmark_incomplete', `benchmark_incomplete: campaign tick failed (${fin?.code ?? 'unknown'})`);
      const byId = new Map();
      for (const c of [...await res.intelligence.store.listActive(), ...await res.intelligence.store.listClosedSince(plan.windows.historyFrom)]) byId.set(c.campaignId, c);
      campaigns = [...byId.values()];
    }

    // Rows: one per committed checkout, with the evaluation-only label fields.
    const labelOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l])));
    const personaOf = new Map(plan.actors.map(a => [a.buyerId, a.persona]));
    const checkouts = (await queryAllByRun(db, 'pay_checkouts', plan.runId)).filter(c => c.eventId);
    const scores = new Map((await queryAllByRun(db, 'pay_scores', plan.runId)).map(s => [s.checkoutId, s]));
    const byCheckout = new Map();
    for (const a of await queryAllByRun(db, 'pay_actions', plan.runId)) { if (!byCheckout.has(a.checkoutId)) byCheckout.set(a.checkoutId, []); byCheckout.get(a.checkoutId).push(a); }
    let modelUnavailable = 0;
    const rows = [];
    for (const c of checkouts.sort((x, y) => x.ts.localeCompare(y.ts) || x.checkoutId.localeCompare(y.checkoutId))) {
      if (scores.get(c.checkoutId)?.model?.status !== 'ok') modelUnavailable++;
      const actions = (byCheckout.get(c.checkoutId) || []).sort((x, y) => x.policyId.localeCompare(y.policyId));
      const l = labelOf.get(c.checkoutId) ?? null;
      const reasonCodes = [...new Set(actions.flatMap(a => a.reasonCodes || []))].sort();
      rows.push({
        ...outcomeRow({ checkout: c, actions, pattern: l?.pattern ?? null, seed }), labelId: l ? l.labelId : null, persona: personaOf.get(c.buyerId) ?? null, reasonCodes,
        boosted: reasonCodes.includes('campaign_boost'), modelRaised: reasonCodes.includes('model_raise'), modelWouldRaise: reasonCodes.includes('model_would_raise'),
        agentRaised: actions.some(a => a.basis === 'agent_raise')
      });
    }
    const rowOf = new Map(rows.map(r => [r.checkoutId, r]));
    const labels = plan.labels.map(l => ({ pattern: l.pattern, detected: l.checkoutIds.some(id => { const r = rowOf.get(id); return Boolean(r && (r.stopped || r.review)); }) }));

    // Chargebacks of authorized checkouts through the REAL P3 pipeline (submit_manual, simulated issuer).
    const authorized = new Set(rows.filter(r => r.authorized === true).map(r => r.checkoutId));
    const plannedOnAuthorized = plan.disputes.filter(d => authorized.has(d.checkoutId));
    const dispute = await runDisputeEpisode({ seed, policy: BENCHMARK_CONFIG.analystPolicy, dataset, disputeFilter: (d) => authorized.has(d.checkoutId) });
    let disputeComplete = true;
    try { assertEpisodeComplete(dispute); } catch { disputeComplete = false; }

    // Campaign account truth (keys in process only).
    let campaignOut = null;
    if (campaigns) {
      const hasher = createKeyedHasher(EVAL_SECRET);
      const accountAttack = new Map();
      for (const e of plan.events) {
        const v = e.value;
        if (e.topic !== CHECKOUT_TOPIC || !v?.checkoutId || !v.buyerId) continue;
        const k = hasher.infraKey('account', v.buyerId);
        accountAttack.set(k, accountAttack.get(k) === true || labelOf.has(v.checkoutId));
      }
      campaignOut = { ...campaignCounts(campaigns, accountAttack), ticks: tickStats.ticks };
    }

    const st = tracked ? tracked.reviewer.status() : null;
    const prev = pipeline.status();
    return {
      seed,
      skipped: plan.skipped.map(x => `${seed}:${x.pattern}:${x.reason}`),
      rows: rows.map(({ checkoutId, labelId, ...rest }) => rest),   // ids stay in process
      labels,
      chargebacks: plannedOnAuthorized.map(d => ({ pattern: labelOf.get(d.checkoutId)?.pattern ?? 'benign', coverage: d.coverage === true })),
      disputes: dispute.rows.map(r => ({ decidedBy: r.decidedBy, state: r.state })),
      checks: { vectorMismatches: modelStats.vectorMismatches, modelUnavailable, disputeComplete },
      model: { vectorsChecked: modelStats.checked, vectorMismatches: modelStats.vectorMismatches, modelUnavailable, raised: rows.filter(r => r.modelRaised).length, wouldRaise: rows.filter(r => r.modelWouldRaise).length },
      campaigns: campaignOut ? { ...campaignOut, boostedCheckouts: rows.filter(r => r.boosted).length, benignBoosted: rows.filter(r => r.boosted && r.pattern === null).length } : null,
      reviewer: st ? {
        queued: prev.reviewsQueued ?? 0, done: st.done ?? 0, escalated: st.escalated ?? 0, skipped: st.skipped ?? 0, skippedBy: { ...(st.skippedBy || {}) },
        stored: prev.agentStored ?? 0, raised: prev.agentRaised ?? 0, capRefused: st.capRefused ?? 0
      } : null
    };
  } finally {
    if (reviewer) {
      try { await reviewer.stop({ timeoutMs: 5000 }); } catch { /* stopping must not mask the episode's outcome */ }
      try { reviewer.restoreLlm?.(); } catch { /* idem */ }
    }
  }
}

// ------------------------------------------------------------------------------------------------------------------ metrics

/** The six metrics plus model / campaign / reviewer counters over a configuration's episodes (pure; no id anywhere). */
export function benchmarkMetrics(episodes, { config }) {
  const setup = SETUP[config];
  const rows = episodes.flatMap(e => e.rows);
  const m = preventionMetrics(rows);
  const detectionByPattern = {};
  for (const p of PATTERNS) {
    const ls = episodes.flatMap(e => e.labels.filter(l => l.pattern === p));
    const detected = ls.filter(l => l.detected).length;
    detectionByPattern[p] = { labels: ls.length, detected, rate: rate(detected, ls.length) };
  }
  const authorizedRows = rows.filter(r => r.authorized === true);
  const chargebacks = episodes.flatMap(e => e.chargebacks);
  const natural = chargebacks.filter(c => !c.coverage);
  const byPattern = {};
  for (const p of ['benign', ...PATTERNS]) {
    const auth = authorizedRows.filter(r => (r.pattern ?? 'benign') === p).length;
    const cb = chargebacks.filter(c => c.pattern === p).length;
    byPattern[p] = { chargebacks: cb, authorized: auth, rate: rate(cb, auth) };
  }
  const disputes = episodes.flatMap(e => e.disputes);
  const decided = disputes.filter(d => d.decidedBy === 'simulated_issuer');
  const won = decided.filter(d => d.state === 'won').length;
  const reviewers = episodes.map(e => e.reviewer).filter(Boolean);
  const skippedBy = {};
  for (const r of reviewers) for (const [k, n] of Object.entries(r.skippedBy || {})) skippedBy[k] = (skippedBy[k] || 0) + n;
  return {
    checkouts: rows.length, legitimate: m.benign.n, fraudCheckouts: m.fraud.n,
    detectionByPattern,
    fraudBlockedUsd: { total: usd2(m.fraud.blockedUsd), observed: usd2(m.fraud.blockedObservedUsd), simulated: usd2(m.fraud.blockedSimulatedUsd), count: m.fraud.blockedCount, fraudUsd: usd2(m.fraud.usd) },
    threeDsPer1000Legit: { all: m.benign.challengesPer1000, netNew: m.benign.netNewPer1000, challenges: m.benign.challenges, netNewChallenges: m.benign.netNewChallenges, challengeFailures: m.benign.challengeFailures },
    falseDeclines: { count: m.benign.falseDeclines, per1000: m.benign.falseDeclinesPer1000, usd: usd2(m.benign.falseDeclineUsd) },
    chargebackRate: { chargebacks: chargebacks.length, coverageForced: chargebacks.length - natural.length, authorizedApproved: authorizedRows.length, rate: rate(chargebacks.length, authorizedRows.length), rateNatural: rate(natural.length, authorizedRows.length), byPattern },
    disputeWinRate: { disputes: disputes.length, decided: decided.length, won, rate: rate(won, decided.length), decidedBy: 'simulated_issuer' },
    reviewLoadPer1000: m.reviewLoad.per1000Checkouts,
    model: {
      mode: setup.model, vectorsChecked: sum(episodes, e => e.model.vectorsChecked), vectorMismatches: sum(episodes, e => e.model.vectorMismatches), modelUnavailable: sum(episodes, e => e.model.modelUnavailable),
      raisedCheckouts: sum(episodes, e => e.model.raised), wouldRaiseCheckouts: sum(episodes, e => e.model.wouldRaise)
    },
    campaigns: setup.campaigns ? {
      enabled: true, detected: sum(episodes, e => e.campaigns?.detected), attack: sum(episodes, e => e.campaigns?.attack), falseCampaigns: sum(episodes, e => e.campaigns?.falseCampaigns), mixed: sum(episodes, e => e.campaigns?.mixed),
      precision: rate(sum(episodes, e => e.campaigns?.attack), sum(episodes, e => e.campaigns?.detected)), ticks: sum(episodes, e => e.campaigns?.ticks),
      boostedCheckouts: sum(episodes, e => e.campaigns?.boostedCheckouts), benignBoosted: sum(episodes, e => e.campaigns?.benignBoosted)
    } : { enabled: false, detected: 0, attack: 0, falseCampaigns: 0, mixed: 0, precision: null, ticks: 0, boostedCheckouts: rows.filter(r => r.boosted).length, benignBoosted: 0 },
    reviewer: setup.agent ? {
      queued: sum(reviewers, r => r.queued), done: sum(reviewers, r => r.done), escalated: sum(reviewers, r => r.escalated), skipped: sum(reviewers, r => r.skipped),
      skippedBy: Object.fromEntries(Object.entries(skippedBy).sort(([a], [b]) => a.localeCompare(b))), stored: sum(reviewers, r => r.stored), raised: sum(reviewers, r => r.raised), capRefused: sum(reviewers, r => r.capRefused),
      maxPerRun: BENCHMARK_REVIEW.maxPerRun
    } : null
  };
}

// ----------------------------------------------------------------------------------------------------------------- the run

/** Writes a complete report once (JSON + newline): an incomplete report never lands; an existing file is never replaced. */
export function writeBenchmarkReport(report, { file }) {
  if (!report?.complete) throw err('benchmark_incomplete', 'benchmark_incomplete: an incomplete run writes nothing');
  if (existsSync(file)) throw err('held_out_spent', 'held_out_spent: this configuration\'s benchmark report already exists');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  return file;
}

/** The seed list a run may use (pure guard; refuses before anything runs). */
export function checkSeeds({ seeds, write }) {
  if (!Array.isArray(seeds) || !seeds.length || !seeds.every(s => Number.isInteger(s) && s >= 0 && s <= 9999)) throw err('invalid_seeds', 'seeds must be a non-empty list of integers 0-9999');
  if (new Set(seeds).size !== seeds.length) throw err('invalid_seeds', 'seeds must not repeat');
  for (const s of seeds) if (NEVER.has(s)) throw err('seed_not_allowed', `seed ${s} is spent, a model training world or the intelligence held-out set`);
  if (write !== true && seeds.some(s => PAY_BENCHMARK_SEEDS.includes(s))) throw err('held_out_requires_write', 'held_out_requires_write: the benchmark seeds 1801-1806 are evaluated only by a writing run (once)');
  if (write === true && JSON.stringify([...seeds]) !== JSON.stringify([...PAY_BENCHMARK_SEEDS])) throw err('write_requires_benchmark_seeds', 'write_requires_benchmark_seeds: a written report covers exactly the seeds 1801-1806');
}

/** Triton parity (controller only, 14b): the first seed's captured vectors scored by Triton vs the staging ONNX in process. */
export async function tritonParity({ seed, dataset, meta, backend, python }) {
  const { plan, fixture } = planFor(seed, dataset);
  const { probs, vectors } = await onnxLookupScorer({ plan, fixture, meta, ...(python ? { python } : {}) });
  const ids = [...vectors.keys()];
  let maxAbsDiff = 0;
  for (let i = 0; i < ids.length; i += 256) {
    const chunk = ids.slice(i, i + 256);
    const r = await backend.predict(chunk.map(id => vectors.get(id)), { checkoutIds: chunk });
    if (!r?.ok || !Array.isArray(r.probs) || r.probs.length !== chunk.length || !r.probs.every(Number.isFinite)) throw err('triton_parity_failed', 'triton_parity_failed: Triton did not score every vector');
    chunk.forEach((id, j) => { maxAbsDiff = Math.max(maxAbsDiff, Math.abs(r.probs[j] - probs.get(id))); });
  }
  if (!Number.isFinite(maxAbsDiff) || maxAbsDiff > PARITY_TOLERANCE) throw err('triton_parity_failed', 'triton_parity_failed: Triton and the staging ONNX differ beyond 1e-5');
  return { maxAbsDiff: Number(maxAbsDiff.toPrecision(3)), n: ids.length, tolerance: PARITY_TOLERANCE };
}

const defaultSafetyHooks = async () => (await import('../../agents/core/safety/index.js')).getAgentSafetyHooks();

/**
 * Runs the configurations in order (each over every seed). `deps` is injectable for tests only: createReviewer, writeReport,
 * safetyHooks, capShared, episode (runBenchmarkEpisode), reportPathFor, tritonBackend, python, readCard.
 * Returns { reports: { <config>: report }, written: { <config>: file } }; throws on any guard, cap breach or incomplete run.
 */
export async function runBenchmark({ seeds = PAY_BENCHMARK_SEEDS, configs = FREE_CONFIGS, maxUsd = 0, write = false, dataset = BENCHMARK_CONFIG.dataset, ledgerFile = PAID_LEDGER_PATH, runId = `PBR-${randomBytes(4).toString('hex')}`, tritonParity: withParity = false, log = console.log, deps = {} } = {}) {
  const {
    createReviewer = createBenchmarkReviewer, writeReport = writeBenchmarkReport, safetyHooks = defaultSafetyHooks, capShared = capSharedClients,
    episode = runBenchmarkEpisode, reportPathFor: pathFor = reportPathFor, tritonBackend = null, python = null, readCard
  } = deps;
  // 1. Everything that can refuse, before any work.
  if (!Array.isArray(configs) || !configs.length || configs.some(c => !CONFIGS.includes(c)) || new Set(configs).size !== configs.length) throw err('unknown_config', `configurations must be distinct values of ${CONFIGS.join(', ')}`);
  const list = [...(seeds || [])];
  checkSeeds({ seeds: list, write });
  const ds = { ...PAY_DATASET_DEFAULTS, ...(dataset || {}) };
  if (write === true) {
    if (JSON.stringify(ds) !== JSON.stringify({ ...BENCHMARK_CONFIG.dataset })) throw err('held_out_dataset', 'held_out_dataset: the benchmark seeds are spent on the frozen dataset only');
    for (const c of configs) if (existsSync(pathFor(c))) throw err('held_out_spent', `held_out_spent: the ${c} benchmark report already exists`);
  }
  const paidConfigs = configs.filter(c => PAID_CONFIGS.includes(c));
  if (paidConfigs.length) {
    if (!(Number(maxUsd) > 0)) throw err('paid_requires_max_usd', 'rules_agent / all are paid: pass --max-usd (controller only)');
    if (Number(maxUsd) > RUN_CAP_USD) throw err('run_cap_too_high', `--max-usd must be <= ${RUN_CAP_USD}`);
    if (await safetyHooks()) throw err('safety_hooks_present', 'a paid run needs a process without the safety runtime\'s agent hooks (stop the gateway)');
  }
  const meta = loadModelMeta(STAGING_DIR);
  let parity = null;
  if (withParity) {
    const backend = tritonBackend ?? (await import('../../services/payments/model/model-scorer.js')).createTritonModelScorer({ meta }).backend;
    parity = await tritonParity({ seed: list[0], dataset, meta, backend, python });
    log(`[benchmark] Triton parity ok: max |dp| ${parity.maxAbsDiff} over ${parity.n} vectors`);
  }
  const limitations = benchmarkLimitations(readCard);

  // 2. One configuration at a time; a paid one under its own durable cap entry.
  const reports = {};
  const written = {};
  for (const config of configs) {
    const paid = PAID_CONFIGS.includes(config);
    const cap = paid ? new FileUsdCap({ file: ledgerFile, runId: `${runId}-${config}`, maxUsd: Number(maxUsd), config }) : null;
    let stopReason = null;
    const onStop = (r) => { stopReason = stopReason || r || 'cap'; };
    const stopped = () => stopReason !== null;
    let undo = [];
    let status = 'failed';
    const episodes = [];
    try {
      if (paid) undo = await capShared(cap, onStop);
      for (const seed of list) {
        const t0 = Date.now();
        episodes.push(await episode({ seed, config, dataset, meta, cap, onStop, stopped, deps: { createReviewer, ...(python ? { python } : {}) } }));
        if (stopped()) throw err('usd_cap_reached', 'usd_cap_reached: the cap refused a paid call; run stopped, no report written');
        log(`[benchmark] ${config} seed ${seed} done in ${Math.round((Date.now() - t0) / 1000)} s`);
      }
      const checks = {
        vectorMismatches: sum(episodes, e => e.checks.vectorMismatches), modelUnavailable: sum(episodes, e => e.checks.modelUnavailable),
        disputeEpisodesIncomplete: episodes.filter(e => e.checks.disputeComplete !== true).length
      };
      if (checks.vectorMismatches || checks.modelUnavailable || checks.disputeEpisodesIncomplete) throw err('benchmark_incomplete', `benchmark_incomplete: ${config} failed its honesty checks ${JSON.stringify(checks)}; nothing written`);
      status = 'complete';
      const metrics = benchmarkMetrics(episodes, { config });
      const report = {
        version: BENCHMARK_VERSION, config, seeds: list, dataset: ds, complete: true,
        frozen: { ...BENCHMARK_CONFIG.frozen, modelSha256: meta.sha256, bandsModel: { ...meta.bands } },
        posture: BENCHMARK_CONFIG.posture, setup: { ...SETUP[config] }, analystPolicy: BENCHMARK_CONFIG.analystPolicy, checks,
        metrics, model: metrics.model, campaigns: metrics.campaigns, reviewer: metrics.reviewer,
        paid: paid ? { maxUsd: Number(maxUsd), spentUsd: r6(cap.spentUsd), capRefused: metrics.reviewer?.capRefused ?? 0, ledgerTotalUsd: r6(cap.totalUsd) } : null,
        tritonParity: parity, skipped: episodes.flatMap(e => e.skipped),
        networkThresholds: structuredClone(BENCHMARK_CONFIG.networkThresholds),
        disclosures: [...BENCHMARK_DISCLOSURES], limitations: [...limitations]
      };
      if (write === true) written[config] = writeReport(report, { file: pathFor(config) });
      reports[config] = report;
    } catch (e) {
      status = e?.code === 'usd_cap_reached' || stopped() ? 'cap_reached' : 'failed';
      if (status === 'cap_reached' && e?.code !== 'usd_cap_reached') throw err('usd_cap_reached', 'usd_cap_reached: the cap refused a paid call; run stopped, no report written');
      throw e;
    } finally {
      for (const fn of undo.reverse()) { try { fn(); } catch { /* restoring must not mask the run's outcome */ } }
      if (cap) { try { cap.finish(status); } catch { /* the spend itself is already on disk */ } }
    }
  }
  return { reports, written };
}
