// backend/evaluation/ato/benchmark.js
/**
 * ATO benchmark (spec §10; plan ATO-4 ruling 17; R4). For each held-out seed (601-606, fresh) a seeded plan with all five
 * campaigns and takeover_ring is replayed through the REAL ingestion + prevention on a private in-memory db, with a private
 * registry at the enforced posture (the four action policies at block), private kill-switch-off controls, the simulator
 * step-up responder and in-process campaign detection. Frozen configuration (versions recorded). Configurations:
 *   rules (TS-ATO-MODEL shadow) | rules_no_campaign (no campaign detection) | rules_model (TS-ATO-MODEL block, raise-only)
 *   | rules_agent (grey-zone agent, PAID) | all (model + agent, PAID).
 * Model probabilities come from the committed ONNX file scored in process (Python onnxruntime, free and offline) or, for
 * the controller, from Triton; --triton-parity compares both (|dp| <= 1e-5). Pass 2 checks that every vector the model
 * step scores equals the captured one (model.vectorMismatch, preflight D-m1).
 * Paid configurations (controller only) need --max-usd (<= 1.00, amendment D-S4) and a process without safety hooks:
 *   - one hard USD cap for the run (UsdCap + capLlmClient: every provider attempt of the agent AND its judge reserves its
 *     worst case first, failures stay charged, SDK retries off) on a fresh LLM client (never the shared singleton);
 *   - a fresh ATO agent inside the d1 MarketDojo sandbox (amendment D-S1): inert memory, KB, loggers, checkpoint store,
 *     a private non-persisting cost tracker (never agent_costs); every tool is stubbed except get_session_timeline, which
 *     reads the episode db (so no live ato_events / sellers reads);
 *   - per episode a fair share of the run budget (maxUsd / paid episodes) in a private in-memory SafetyBudget and a review
 *     rate limit that is configurable and high by default (amendment D-S2), with reviewed / skipped counts reported;
 *   - a cap refusal stops the run: the current episode finishes (its remaining reviews are skipped), then the run throws
 *     usd_cap_reached and writes no report (a partial agent measurement is never stored).
 * The ONNX file scored in process is hashed and must equal meta.sha256 (frozen.onnxSha256 records the computed hash).
 * Reports hold counts, rates and codes only. Only the metric layer (summarizeEpisode) reads ground truth.
 */
import { createHash, randomBytes } from 'crypto';
import { writeFileSync, readFileSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { FEATURES_VERSION } from '../../agents/core/account-security/features.js';
import { createAtoPrevention } from '../../services/ato/prevention.js';
import { createStepUpResponder } from '../../services/ato/simulator/step-up-responder.js';
import { ALL_CAMPAIGN_TYPES } from '../../services/ato/simulator/plan.js';
import { ATO_POLICY_IDS } from '../../services/ato/policies/ato-pack.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { KILL_CHAIN_CONFIG } from '../../services/ato/kill-chain.js';
import { ACTION_RULES } from '../../services/ato/decide.js';
import { CAMPAIGN_CONFIG } from '../../services/ato/campaigns/config.js';
import { loadModelMeta, MODEL_CARD_URL } from '../../services/ato/model/model-meta.js';
import { ModelScorer } from '../../services/ato/model/model-scorer.js';
import { replayPlan, REPLAY_BANDS } from './replay.js';
import { scoreWithOnnx, captureVectors, benchmarkLookupBackend, verifyOnnxFile, ONNX_PATH } from './onnx-scoring.js';
export { scoreWithOnnx, captureVectors, benchmarkLookupBackend };
import { planFor, ACCOUNT_TAKEOVER_TYPES } from './datasets.js';
import { privateRegistry, summarizePrevention, episodeCampaigns, EVAL_CONTROLS, rows, round } from './prevention-eval.js';
import { campaignOutcomes } from './campaign-outcomes.js';
import { BENCHMARK_SEEDS, BENCHMARK_ANCHOR, CALIBRATION_SEEDS_USED, TRAINING_SPLITS, BOOST_SEEDS, PARITY_SEED } from './seeds.js';

export const BENCHMARK_GENERATOR = 'ato-benchmark-v1';
export const CONFIGS = Object.freeze({
  rules: Object.freeze({ model: false, agent: false, campaigns: true }),
  rules_no_campaign: Object.freeze({ model: false, agent: false, campaigns: false }),
  rules_model: Object.freeze({ model: true, agent: false, campaigns: true }),
  rules_agent: Object.freeze({ model: false, agent: true, campaigns: true }),
  all: Object.freeze({ model: true, agent: true, campaigns: true })
});
export const DEFAULT_CONFIGS = Object.freeze(['rules', 'rules_no_campaign', 'rules_model']);
export const PAID_CONFIGS = new Set(['rules_agent', 'all']);
export const MAX_USD_PER_RUN = 1;   // amendment D-S4: each paid configuration runs at --max-usd 1.00 (total paid <= $2.00)
export const BENCHMARK_DEFAULTS = Object.freeze({ sellers: 30, minutes: 60, historyDays: 14 });
/** Amendment D-S2: the live reviewer's 20 reviews per wall-clock hour would starve every seed after the first, so the
 *  benchmark's limits are high and configurable; the per-episode budget share is what binds. */
export const BENCHMARK_REVIEW_DEFAULTS = Object.freeze({ maxPerHour: 1000, callsPerMinute: 60, queueMax: 200 });
const REVIEW_BOUNDS = Object.freeze({ maxPerHour: [1, 100000], callsPerMinute: [1, 600], queueMax: [1, 10000] });
export const PARITY_TOLERANCE = 1e-5;
export const REPORTS_DIR = fileURLToPath(new URL('./reports/benchmark', import.meta.url));
const LIMITATIONS = Object.freeze([
  'Simulated traffic only; per-type numbers rest on a few labels per seed (6 seeds: about 6 labels per takeover type).',
  'Enforced posture in a private copy: every ATO action policy at block. Live policies stay in shadow.',
  'The plan has no defences: attacker events after a stop still arrive and count as prevented.',
  'Agent configurations: a fresh ATO agent in the MarketDojo sandbox; its legacy ato_events tools, get_session_risk_profile, KB and memory are stubbed (no data), so only get_session_timeline (the episode db) informs it. Thresholds are read from their singleton (read only).',
  'Agent configurations: each episode gets an equal share of --max-usd (reserve $0.02 per review, reconciled); every provider attempt is under one hard cap for the run.',
  'Time to detect is measured from event timestamps: the agent\'s decision latency (a deferred grey review) is not in it.',
  'Push step-up does not stop MFA fatigue (the victim already approves pushes).'
]);
/** Final fix I2 (controller ruling): the model card's leave-one-type-out caveat qualifies the most flattering row
 *  (rules_model), so the report's limitations START with it: the card limitation matched by content, then the per-type
 *  leave-one-type-out AUC from the card, then the benchmark's own list. No readable card -> the benchmark list alone. */
const LEAVE_ONE_OUT_RE = /leave-?one-?type-?out|absent from training/i;
export function benchmarkLimitations(card) {
  const caveats = [];
  const lims = Array.isArray(card?.limitations) ? card.limitations.filter(x => typeof x === 'string') : [];
  caveats.push(...lims.filter(x => LEAVE_ONE_OUT_RE.test(x)));
  const loto = card?.leaveOneTypeOut && typeof card.leaveOneTypeOut === 'object' ? Object.entries(card.leaveOneTypeOut)
    .filter(([t, m]) => /^[a-z0-9_]{1,40}$/.test(t) && Number.isFinite(m?.auc)).sort(([a], [b]) => a.localeCompare(b)) : [];
  if (loto.length) caveats.push(`Model card leave-one-type-out AUC: ${loto.map(([t, m]) => `${t} ${m.auc.toFixed(3)}`).join(', ')} (a type the model never saw in training is caught far less well; the rules_model numbers are on known templates).`);
  return [...caveats, ...LIMITATIONS];
}
function readModelCard(url = MODEL_CARD_URL) {
  try { return JSON.parse(readFileSync(url, 'utf8')); } catch { return null; }
}
/** Fix round 1 (6): every sandboxed tool answers with an EMPTY SUCCESS in its own result shape — what the live tool returns
 *  when its tables hold nothing for the seller (legacy ato_events tools; get_session_risk_profile with no sellers row and no
 *  profile updates; empty KB and memory) — so the agent never re-plans around a failed tool (extra paid calls). Only
 *  get_session_timeline carries data (the episode db).
 *  Final fix I1: the fixtures are NEUTRAL. The live check_device_trust answers an empty table with riskLevel HIGH ("Unknown
 *  device"), which in the sandbox would tell the agent every device of every seller is high risk; here it answers "no data"
 *  (riskLevel UNKNOWN, trustScore and isKnownDevice null). No fixture carries a HIGH / MEDIUM / CRITICAL level or a non-zero
 *  score. The call's sellerId / deviceFingerprint are echoed where the live tool returns them (SANDBOX_TOOL_ECHO). */
export const SANDBOX_TOOL_FIXTURES = Object.freeze({
  check_device_trust: { deviceFingerprint: null, trustScore: null, isKnownDevice: null, eventsCount: 0, riskLevel: 'UNKNOWN', reason: 'No device history in the sandbox (no data)' },
  detect_impossible_travel: { impossibleTravel: false, reason: 'No previous events to compare', riskScore: 0 },
  check_login_velocity: { totalAttempts: { '15min': [], '1h': [], '24h': [] }, failedCounts: { '15min': 0, '1h': 0, '24h': 0 }, bruteForce: false, sustainedAttack: false, distributedAttack: false, riskScore: 0, riskLevel: 'LOW' },
  check_credential_patterns: { totalAttempts: 0, failedAttempts: 0, failRate: 0, uniqueUserAgents: 0, uniqueIPs: 0, highDiversity: false, multiIP: false, credentialStuffingLikely: false, riskScore: 0, riskLevel: 'LOW' },
  get_session_risk_profile: { sellerId: null, mfaEnabled: true, recentCriticalChanges: 0, recentPasswordChange: false, recentBankChange: false, recentEmailChange: false, accountAge: null, riskScore: 0, riskLevel: 'LOW' },
  search_knowledge_base: { results: [], count: 0 },
  retrieve_memory: { memories: [], count: 0 }
});
/** The params each live tool returns in its data (same field names): echoed from the call, strings only. */
export const SANDBOX_TOOL_ECHO = Object.freeze({ check_device_trust: Object.freeze(['deviceFingerprint']), get_session_risk_profile: Object.freeze(['sellerId']) });
/** The sandbox result of one tool call: a fresh copy of its neutral fixture with the call's params echoed. */
export function sandboxToolResult(name, params = {}) {
  if (!Object.hasOwn(SANDBOX_TOOL_FIXTURES, name)) return { success: false, error: 'no_sandbox_fixture' };
  const data = structuredClone(SANDBOX_TOOL_FIXTURES[name]);
  for (const k of SANDBOX_TOOL_ECHO[name] || []) data[k] = typeof params?.[k] === 'string' ? params[k] : null;
  return { success: true, data };
}
const NON_BENCHMARK_SEEDS = new Set([...CALIBRATION_SEEDS_USED, PARITY_SEED, ...Object.values(TRAINING_SPLITS).flatMap(s => s.seeds), ...BOOST_SEEDS]);
/** Fix round 1 (9): a --seeds override is flagged, with any seed already used for calibration, parity, training or the boost. */
export function seedCheck(seeds) {
  const seedsOverride = seeds.length !== BENCHMARK_SEEDS.length || seeds.some((s, i) => s !== BENCHMARK_SEEDS[i]);
  return { seedsOverride, overlap: [...new Set(seeds.filter(s => NON_BENCHMARK_SEEDS.has(s)))].sort((a, b) => a - b) };
}
const CODE_KEY_RE = /^[a-z0-9_]{1,64}(:[a-z0-9_]{1,40})?$/;
const err = (code, message) => Object.assign(new Error(message), { code });

export async function scoreWithTriton(rowsIn, { client, batch = 256 }) {
  const out = new Map();
  for (let i = 0; i < rowsIn.length; i += batch) {
    const chunk = rowsIn.slice(i, i + batch);
    const r = await client.infer(chunk.map(x => x.vector));
    if (!r?.ok) throw err(`triton_${/^[a-z0-9_]{1,40}$/.test(String(r?.reason)) ? r.reason : 'error'}`, `Triton scoring failed: ${r?.reason}`);
    if (!Array.isArray(r.probs) || r.probs.length !== chunk.length || !r.probs.every(Number.isFinite)) throw err('triton_bad_output', 'Triton returned the wrong number of probabilities');
    chunk.forEach((x, j) => out.set(x.id, r.probs[j]));
  }
  return out;
}

const planOf = (seed, episode) => planFor(seed, { ...BENCHMARK_DEFAULTS, ...episode, anchor: BENCHMARK_ANCHOR, campaigns: ALL_CAMPAIGN_TYPES });

async function episodeBudget(shareUsd) {
  const { SafetyBudget } = await import('../../agents/core/safety/budget.js');
  return new SafetyBudget({ dailyCapUsd: shareUsd, redisProvider: () => null, keyPrefix: `safety:spend:ato-bench-${randomBytes(4).toString('hex')}`, defaultCapUsd: shareUsd });
}

const agentBlock = (st) => {
  const skippedBy = {};
  for (const [k, n] of Object.entries(st?.skippedBy || {})) {
    const key = CODE_KEY_RE.test(k) ? k : 'other';
    skippedBy[key] = (skippedBy[key] || 0) + (Number.isInteger(n) && n > 0 ? n : 0);
  }
  return { reviewed: Number.isInteger(st?.done) ? st.done : 0, skippedBy, capRefused: Number.isInteger(st?.capRefused) ? st.capRefused : 0 };
};

async function runEpisode({ plan, seed, config, model, meta, paid }) {
  const cfg = CONFIGS[config];
  const registry = await privateRegistry({ posture: 'enforced', overrides: { [ATO_POLICY_IDS.MODEL]: cfg.model ? 'block' : 'shadow' } });
  const responder = createStepUpResponder({ labels: plan.labels, seed });
  const clock = () => Date.parse(plan.windows.anchor);
  const campaigns = cfg.campaigns ? episodeCampaigns({ plan }) : null;
  const backend = cfg.model ? benchmarkLookupBackend(model.probs, model.vectors) : null;
  let prevention = null;
  let reviewer = null;
  const { db } = await replayPlan({
    plan, weights: ATO_WEIGHTS, bands: REPLAY_BANDS, clock, onBeforeEvent: campaigns?.onBeforeEvent ?? null,
    beforeIngest: async ({ getDb, ingestion }) => {
      if (backend) ingestion.setModel(new ModelScorer({ meta, backend, timeoutMs: 1000 }));
      if (campaigns) campaigns.attach({ getDb, ingestion });
      if (cfg.agent) { reviewer = await paid.agentFactory({ getDb, budget: await episodeBudget(paid.shareUsd), shareUsd: paid.shareUsd, maxUsd: paid.maxUsd, cap: paid.cap, review: paid.review, onStop: paid.onStop }); paid.reviewer = reviewer; }
      prevention = createAtoPrevention({
        getDb, getRegistry: () => registry, getAudit: () => null, getControls: () => EVAL_CONTROLS, reviewer, clock, log: () => {},
        onChallengeIssued: async (challenge) => {
          const { outcome, delayMs } = responder.respond(challenge);
          await prevention.stepUp.resolve(challenge.challengeId, outcome, new Date(Date.parse(challenge.issuedAt) + delayMs).toISOString());
        }
      });
      ingestion.setPrevention(prevention);
    }
  });
  await prevention.stop({ timeoutMs: cfg.agent ? 900000 : 5000 });   // deferred reviews settle before the metrics
  if (paid) paid.reviewer = null;
  // M1: runBenchmark reads paid.stopped only after this function returns, i.e. after prevention.stop settled the episode
  const st = reviewer?.status?.() ?? null;
  const spendUsd = st ? Number(st.capSpentUsd ?? st.chargedUsd ?? 0) || 0 : 0;
  return { db, spendUsd, withCampaigns: Boolean(campaigns), withModel: cfg.model, vectorMismatch: backend?.stats.mismatches ?? 0, agent: cfg.agent ? agentBlock(st) : null };
}

const pickCashout = (t) => ({ labels: t?.labels ?? 0, withCashout: t?.withCashout ?? 0, stoppedBeforeCashout: t?.stoppedBeforeCashout ?? 0 });

/** Campaign metrics for one episode (metric layer). Fix round 1 (5): a superseded campaign is a duplicate merged into its
 *  survivor, so it is counted apart (supersededCampaigns) and left out of detected / attack / false / mixed and the
 *  Jaccard match; stale campaigns (closed for inactivity) are real detections and stay in, also counted as staleCampaigns
 *  (staleFalseCampaigns: those with no attacked member). False / mixed / attack follow campaign-outcomes.js. */
export function summarizeCampaigns({ plan, campaigns: all }) {
  const superseded = all.filter(c => c.status === 'CLOSED' && c.closedReason === 'superseded');
  const detected = all.filter(c => !(c.status === 'CLOSED' && c.closedReason === 'superseded'));
  const stale = detected.filter(c => c.status === 'CLOSED' && c.closedReason === 'stale');
  const events = new Map(plan.events.map(e => [e.eventId, e]));
  const gt = new Map();
  for (const l of plan.labels) {
    if (!gt.has(l.campaignId)) gt.set(l.campaignId, { members: new Set(), first: null });
    const g = gt.get(l.campaignId);
    g.members.add(l.sellerId);
    const f = l.eventIds.map(id => events.get(id)?.ts).filter(Boolean).sort()[0];
    if (f && (!g.first || f < g.first)) g.first = f;
  }
  const multi = [...gt.values()].filter(g => g.members.size >= 2);
  const jac = (a, b) => { const inter = [...a].filter(x => b.has(x)).length; return inter / new Set([...a, ...b]).size; };
  const best = multi.map(g => detected.map(c => ({ c, j: jac(g.members, new Set(c.members || [])) })).sort((x, y) => y.j - x.j)[0] ?? null);
  const outcomes = campaignOutcomes(detected, plan.labels);
  return {
    groundTruth: multi.length, detected: detected.length,
    meanJaccard: multi.length ? round(best.reduce((s, b) => s + (b?.j ?? 0), 0) / multi.length) : null,
    attackCampaigns: outcomes.attackCampaigns, falseCampaigns: outcomes.falseCampaigns, mixedCampaigns: outcomes.mixedCampaigns,
    benignMembers: outcomes.benignMembersInCampaigns,
    supersededCampaigns: superseded.length, staleCampaigns: stale.length, staleFalseCampaigns: campaignOutcomes(stale, plan.labels).falseCampaigns,
    ttdMinutes: best.map((b, i) => (b && b.j > 0 ? (Date.parse(b.c.detectedAt) - Date.parse(multi[i].first)) / 60000 : null)).filter(x => x !== null && Number.isFinite(x))
  };
}

/** The metric layer (the only place ground truth is read). */
export function summarizeEpisode({ plan, db, spendUsd = 0, withCampaigns = true, withModel = false, vectorMismatch = 0, agent = null }) {
  const base = summarizePrevention({ plan, db, posture: 'enforced' });
  const actions = rows(db, 'ato_actions');
  const events = new Map(plan.events.map(e => [e.eventId, e]));
  const byType = {};
  for (const l of plan.labels) {
    const t = (byType[l.attackType] ||= { labels: 0, detected: 0, firstActionStages: {}, ttd: [] });
    t.labels++;
    const mine = new Set(l.eventIds);
    const acts = actions.filter(a => mine.has(a.eventId)).sort((a, b) => a.ts.localeCompare(b.ts));
    if (!acts.length) continue;
    t.detected++;
    t.firstActionStages[acts[0].killChainStage] = (t.firstActionStages[acts[0].killChainStage] || 0) + 1;
    const first = l.eventIds.map(id => events.get(id)?.ts).filter(Boolean).sort()[0];
    t.ttd.push((Date.parse(acts[0].ts) - Date.parse(first)) / 1000);
  }
  const campaigns = withCampaigns ? summarizeCampaigns({ plan, campaigns: rows(db, 'ato_campaigns') }) : null;
  const scored = rows(db, 'auth_events').filter(e => e.score);
  // amendment D-S3: stop-before-cash-out per attack type, takeover_ring included (the takeover total keeps the calibration definition)
  const cashoutByType = Object.fromEntries(Object.entries(base.attacks.byType).map(([t, v]) => [t, pickCashout(v)]));
  return {
    byType, cashout: pickCashout(base.attacks.accountTakeover), cashoutByType, payoutHeldUsd: base.attacks.heldUsd, attackPayoutUsd: base.attacks.attackPayoutUsd,
    benignLogins: base.benignLogins, friction: base.friction, falseLockRecommendations: base.friction.falseLockCases, campaigns,
    model: withModel ? { scoredEvents: scored.filter(e => e.model?.status === 'ok').length, unscoredEvents: scored.filter(e => e.model?.status !== 'ok').length, vectorMismatch } : null,
    agent, spendUsd
  };
}

const addCounts = (into, from, keys) => { for (const k of keys) into[k] = (into[k] || 0) + (from?.[k] ?? 0); return into; };

export function aggregate(summaries) {
  const out = { detection: { byType: {}, accountTakeover: { labels: 0, detected: 0, rate: null } }, cashout: { labels: 0, withCashout: 0, stoppedBeforeCashout: 0, byType: {} }, payoutHeldUsd: 0, attackPayoutUsd: 0,
    friction: { stepUpsPer1000BenignLogins: null, benignStepUps: 0, benignHolds: 0, benignHeldUsd: 0, bankChange: { benignEvents: 0, benignWithAction: 0, wouldBeStepUps: 0 } },
    falseLockRecommendations: 0, campaigns: null, model: null, agent: null, spendUsd: 0 };
  const CASH = ['labels', 'withCashout', 'stoppedBeforeCashout'];
  let benignLogins = 0;
  const ttd = {};
  const camp = [];
  for (const s of summaries) {
    for (const [t, v] of Object.entries(s.byType)) {
      const m = (out.detection.byType[t] ||= { labels: 0, detected: 0, rate: null, firstActionStages: {}, ttdSeconds: null });
      m.labels += v.labels; m.detected += v.detected;
      for (const [st, n] of Object.entries(v.firstActionStages)) m.firstActionStages[st] = (m.firstActionStages[st] || 0) + n;
      (ttd[t] ||= []).push(...v.ttd);
    }
    addCounts(out.cashout, s.cashout, CASH);
    for (const [t, v] of Object.entries(s.cashoutByType || {})) addCounts(out.cashout.byType[t] ||= {}, v, CASH);
    out.payoutHeldUsd += s.payoutHeldUsd; out.attackPayoutUsd += s.attackPayoutUsd;
    benignLogins += s.benignLogins;
    addCounts(out.friction, s.friction, ['benignStepUps', 'benignHolds', 'benignHeldUsd']);
    addCounts(out.friction.bankChange, s.friction.bankChange, ['benignEvents', 'benignWithAction', 'wouldBeStepUps']);
    out.falseLockRecommendations += s.falseLockRecommendations;
    out.spendUsd += s.spendUsd;
    if (s.campaigns) camp.push(s.campaigns);
    if (s.model) out.model = addCounts(out.model || {}, s.model, ['scoredEvents', 'unscoredEvents', 'vectorMismatch']);
    if (s.agent) {
      const a = (out.agent ||= { reviewed: 0, skippedBy: {}, capRefused: 0 });
      a.reviewed += s.agent.reviewed; a.capRefused += s.agent.capRefused;
      for (const [k, n] of Object.entries(s.agent.skippedBy)) a.skippedBy[k] = (a.skippedBy[k] || 0) + n;
    }
  }
  out.cashout.byType = Object.fromEntries(Object.entries(out.cashout.byType).sort(([a], [b]) => a.localeCompare(b)));
  for (const [t, m] of Object.entries(out.detection.byType)) {
    m.rate = m.labels ? round(m.detected / m.labels) : null;
    const sorted = [...(ttd[t] || [])].sort((a, b) => a - b);
    const n = sorted.length;
    m.ttdSeconds = n ? { median: sorted[Math.floor((n - 1) / 2)], p90: sorted[Math.min(n - 1, Math.ceil(0.9 * n) - 1)] } : null;
    if (ACCOUNT_TAKEOVER_TYPES.includes(t)) { out.detection.accountTakeover.labels += m.labels; out.detection.accountTakeover.detected += m.detected; }
  }
  const at = out.detection.accountTakeover;
  at.rate = at.labels ? round(at.detected / at.labels) : null;
  out.friction.stepUpsPer1000BenignLogins = benignLogins ? round((out.friction.benignStepUps / benignLogins) * 1000, 2) : null;
  if (camp.length) {
    const minutes = camp.flatMap(c => c.ttdMinutes).sort((a, b) => a - b);
    const gt = camp.reduce((n, c) => n + c.groundTruth, 0);
    const sum = (k) => camp.reduce((n, c) => n + c[k], 0);
    out.campaigns = { groundTruth: gt, detected: sum('detected'), meanJaccard: gt ? round(camp.reduce((s, c) => s + (c.meanJaccard ?? 0) * c.groundTruth, 0) / gt) : null,
      attackCampaigns: sum('attackCampaigns'), falseCampaigns: sum('falseCampaigns'), mixedCampaigns: sum('mixedCampaigns'), benignMembers: sum('benignMembers'),
      supersededCampaigns: sum('supersededCampaigns'), staleCampaigns: sum('staleCampaigns'), staleFalseCampaigns: sum('staleFalseCampaigns'),
      ttdMinutesMedian: minutes.length ? minutes[Math.floor((minutes.length - 1) / 2)] : null };
  }
  out.spendUsd = round(out.spendUsd, 6);
  out.payoutHeldUsd = round(out.payoutHeldUsd, 2);
  out.attackPayoutUsd = round(out.attackPayoutUsd, 2);
  out.friction.benignHeldUsd = round(out.friction.benignHeldUsd, 2);
  return out;
}

/** Paid path (controller only): a fresh ATO agent inside the MarketDojo sandbox (D-S1) whose session-timeline tool reads
 *  the episode db, on a fresh LLM client whose every attempt (agent and judge) goes through the run's hard cap (D-S4),
 *  behind a reviewer that draws on this episode's budget share with the benchmark's review limits (D-S2). */
export async function createBenchmarkReviewer({ getDb, budget, shareUsd, cap, review = BENCHMARK_REVIEW_DEFAULTS, llmClient = null, onStop = () => {} }) {
  if (!cap || typeof cap.fits !== 'function') throw err('cap_required', 'the paid agent path needs the run\'s hard USD cap');
  const [{ ATODetectionAgent }, { createSessionTimelineTool }, reviewMod, { SafetyRateLimiter }, sandbox, { createBenchCostTracker }, { capLlmClient }, { LLMClient }, { modelPricing }] = await Promise.all([
    import('../../agents/specialized/ato-detection-agent.js'), import('../../agents/specialized/session-timeline.js'),
    import('../../services/ato/review.js'), import('../../agents/core/safety/llm-rate-limiter.js'),
    import('../safety/benchmarks/marketdojo/sandbox.js'), import('../safety/benchmarks/defense-runtime.js'),
    import('../safety/benchmarks/capped-llm.js'), import('../../agents/core/llm-client.js'), import('../../agents/core/cost-tracker.js')
  ]);
  const llm = llmClient ?? new LLMClient({ agentId: reviewMod.REVIEW_AGENT_ID });   // fresh: the shared singleton is never capped or mutated
  if (!llm?.enabled) throw err('agent_llm_disabled', 'the agent configurations need a real LLM (USE_LLM=true and a provider key): the no-LLM fallback is not the agent');
  if (!modelPricing(llm.model)) throw err('agent_llm_unpriced', 'the agent model has no price: the hard cap needs real prices');
  let reviewer = null;
  // fix round 1 (2): the first refused attempt flags the run and stops this reviewer (the current review finishes on the
  // agent's fallback; queued reviews are skipped as `stopped`); runBenchmark then throws usd_cap_reached
  const capped = capLlmClient(llm, cap, { onStop: (reason) => { onStop(reason); void reviewer?.stop({ timeoutMs: 0 }); } });
  const costTracker = createBenchCostTracker();
  const agent = new ATODetectionAgent();
  await new Promise(r => setImmediate(r));   // the constructor's registerTools() is async (ato-detection-agent.js:101)
  // Every tool serves its empty-success fixture (SANDBOX_TOOL_FIXTURES) and never reads a live table; a tool the agent
  // registers without a fixture would fail ({ success: false }) — the fixture test pins that none does.
  sandbox.sandboxAgent(agent, { tools: structuredClone(SANDBOX_TOOL_FIXTURES), memory: [], kb: [] }, { llmClient: llm, costTracker });
  // final fix I1: the fixture handlers echo the call's params (sandboxToolResult); late registrations get the same handler
  const echoing = (name) => async (params) => sandboxToolResult(name, params);
  for (const [name, tool] of agent.tools) agent.tools.set(name, { ...tool, handler: echoing(name) });
  agent.registerTool = (name, description, _handler, meta = {}) => agent.tools.set(name, { name, description, meta, handler: echoing(name) });
  const timeline = agent.tools.get('get_session_timeline');
  agent.tools.set('get_session_timeline', { ...timeline, handler: createSessionTimelineTool({ getDb }) });
  // the judge reviews BLOCK decisions: same capped client, same private tracker (sandboxAgent gave it the shared one)
  if (agent.agentJudge) agent.agentJudge.llmClient = sandbox.sandboxLlmClient(llm, { costTracker });
  reviewer = new reviewMod.GreyZoneReviewer({
    getAgent: () => agent, budget, limiter: new SafetyRateLimiter({ perMinute: review.callsPerMinute }),
    costProbe: () => costTracker.getAgentCost(reviewMod.REVIEW_AGENT_ID)?.totalCostUsd ?? 0,
    config: { ...reviewMod.REVIEW_DEFAULTS, maxPerHour: review.maxPerHour, callsPerMinute: review.callsPerMinute, queueMax: review.queueMax, dailyBudgetUsd: shareUsd },
    log: () => {}
  });
  const capAtStart = cap.spentUsd;
  const refusedAtStart = capped.stats.refused;
  const status = reviewer.status.bind(reviewer);
  reviewer.status = () => ({ ...status(), capSpentUsd: round(cap.spentUsd - capAtStart, 6), capRefused: capped.stats.refused - refusedAtStart });
  return reviewer;
}

/** D-S4 defence in depth (MarketDojo precedent): any helper that reaches the process's shared LLM client (no agent id)
 *  during a paid run is under the same hard cap, records cost on a private tracker (never agent_costs) and skips
 *  PromptLayer. Returns the undo functions (own properties only, so restoring deletes what was not there). */
async function capSharedClients(cap, onStop = () => {}) {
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

function resolveReview(review) {
  const out = { ...BENCHMARK_REVIEW_DEFAULTS, ...(review || {}) };
  for (const [k, [lo, hi]] of Object.entries(REVIEW_BOUNDS)) {
    if (!Number.isInteger(out[k]) || out[k] < lo || out[k] > hi) throw err('invalid_review_config', `review.${k} must be an integer in [${lo}, ${hi}]`);
  }
  if (Object.keys(out).some(k => !Object.hasOwn(REVIEW_BOUNDS, k))) throw err('invalid_review_config', 'unknown review setting');
  return out;
}

export async function runBenchmark({ seeds = BENCHMARK_SEEDS, configs = DEFAULT_CONFIGS, model = 'onnx', tritonParity = false, maxUsd = 0, write = false, reportsDir = REPORTS_DIR, scoreVectors = null, tritonClient = null, agentFactory = createBenchmarkReviewer, review = null, episode = BENCHMARK_DEFAULTS, python = 'python3', onnxPath = ONNX_PATH, log = console.log, now = () => new Date() } = {}) {
  const bad = configs.filter(c => !Object.hasOwn(CONFIGS, c));
  if (bad.length || !configs.length) throw err('unknown_config', `unknown configuration(s): ${bad.join(',') || '(none given)'}`);
  const paidConfigs = configs.filter(c => PAID_CONFIGS.has(c));
  if (paidConfigs.length && !(Number(maxUsd) > 0)) throw err('paid_config_requires_max_usd', 'rules_agent / all are paid: pass --max-usd (controller only)');
  if (Number(maxUsd) > MAX_USD_PER_RUN) throw err('max_usd_above_cap', `--max-usd must be <= ${MAX_USD_PER_RUN}`);
  if (!['onnx', 'triton'].includes(model)) throw err('unknown_model_source', '--model must be onnx or triton');
  if ((model === 'triton' || tritonParity) && !tritonClient) throw err('triton_client_required', 'Triton scoring needs a client (TRITON_URL)');
  if (!seeds.length || seeds.some(s => !Number.isInteger(s))) throw err('invalid_seeds', 'seeds must be a non-empty list of integers');
  const reviewConfig = paidConfigs.length ? resolveReview(review) : null;
  const meta = loadModelMeta();
  const withModel = configs.some(c => CONFIGS[c].model);
  // fix round 1 (4): the ONNX file scored in process must be the one meta.json describes
  let onnxSha256 = null;
  if (withModel && (model === 'onnx' || tritonParity)) {
    onnxSha256 = verifyOnnxFile(meta, onnxPath);   // onnx_unreadable / onnx_sha_mismatch (shared with the prevention-eval CLI)
  }
  let paid = null;
  if (paidConfigs.length) {
    // fix round 1 (3): installed safety hooks would run their own paid layers (judge, grounding) outside this run's cap
    const { getAgentSafetyHooks } = await import('../../agents/core/safety/index.js');
    if (getAgentSafetyHooks()) throw err('safety_hooks_present', 'a paid benchmark run needs a process without safety hooks (their paid layers are outside the cap)');
    const { UsdCap } = await import('../safety/classifier/generate-training.js');
    paid = { agentFactory, cap: new UsdCap(Number(maxUsd)), maxUsd: Number(maxUsd), shareUsd: Number(maxUsd) / (seeds.length * paidConfigs.length), review: reviewConfig, stopped: null, reviewer: null };
    // final fix minor 11 (M2): a refusal anywhere (the agent's capped client OR a shared client via capSharedClients) flags
    // the run AND stops the current episode's reviewer at once (queued reviews are skipped, not spent on measurement time)
    paid.onStop = (reason) => {
      paid.stopped = paid.stopped || reason || 'cap';
      const r = paid.reviewer;
      if (r) void Promise.resolve().then(() => r.stop?.({ timeoutMs: 0 })).catch(() => {});
    };
  }
  const perConfig = Object.fromEntries(configs.map(c => [c, []]));
  let parity = null;
  const undo = paid ? await capSharedClients(paid.cap, paid.onStop) : [];
  try {
    for (const seed of seeds) {
      const plan = planOf(seed, episode);
      let modelInputs = null;
      if (withModel) {
        const vecs = await captureVectors(plan, { featureIds: meta.featureIds });
        const viaOnnx = async () => (scoreVectors ?? ((v) => scoreWithOnnx(v, { python, model: onnxPath })))(vecs);
        const probs = model === 'onnx' ? await viaOnnx() : await scoreWithTriton(vecs, { client: tritonClient });
        if (tritonParity) {
          const [a, b] = model === 'onnx' ? [probs, await scoreWithTriton(vecs, { client: tritonClient })] : [await viaOnnx(), probs];
          const diff = Math.max(0, ...vecs.map(v => Math.abs(a.get(v.id) - b.get(v.id))));
          if (!Number.isFinite(diff) || diff > PARITY_TOLERANCE) throw err('triton_parity_failed', `Triton and ONNX differ by ${diff}`);
          parity = { maxAbsDiff: Math.max(parity?.maxAbsDiff ?? 0, diff), n: (parity?.n ?? 0) + vecs.length };
        }
        modelInputs = { probs, vectors: new Map(vecs.map(v => [v.id, v.vector])) };
      }
      for (const c of configs) {
        const ep = await runEpisode({ plan, seed, config: c, model: modelInputs, meta, paid });
        perConfig[c].push(summarizeEpisode({ plan, db: ep.db, spendUsd: ep.spendUsd, withCampaigns: ep.withCampaigns, withModel: ep.withModel, vectorMismatch: ep.vectorMismatch, agent: ep.agent }));
        log(`[benchmark] seed ${seed} ${c} done`);
        if (paid?.stopped === 'no_credit') throw err('openai_no_credit', `openai_no_credit: OpenAI has no credit (seed ${seed} ${c}); a benchmark never falls back to a local model: run stopped, no report written`);
        if (paid?.stopped) throw err('usd_cap_reached', `the run's USD cap ($${paid.maxUsd}) refused a paid call during seed ${seed} ${c}: run stopped, no report written`);
      }
    }
  } finally {
    for (const fn of undo.reverse()) { try { fn(); } catch { /* restoring must not mask the run's outcome */ } }
  }
  const agg = Object.fromEntries(configs.map(c => [c, aggregate(perConfig[c])]));
  // fix round 1 (8): what each paid configuration was allowed and spent (the hard-cap meter), and any cap refusal
  for (const c of configs) agg[c].paid = PAID_CONFIGS.has(c) ? { maxUsd: paid.maxUsd, allocatedUsd: round(paid.shareUsd * seeds.length, 6), spentUsd: agg[c].spendUsd, capRefused: agg[c].agent?.capRefused ?? 0 } : null;
  const frozen = { onnxSha256, weightsVersion: ATO_WEIGHTS.version, featuresVersion: FEATURES_VERSION, killChainVersion: KILL_CHAIN_CONFIG.version, actionRulesVersion: ACTION_RULES.version, campaignVersion: CAMPAIGN_CONFIG.version, modelVersion: meta.version, modelSha256: meta.sha256, modelBands: { ...meta.bands }, bands: { ...REPLAY_BANDS } };
  const createdAt = now().toISOString();
  const digest = createHash('sha256').update(JSON.stringify({ seeds, episode, frozen, configs: agg })).digest('hex').slice(0, 8);
  const report = { reportId: `ato-benchmark-${createdAt.slice(0, 10).replace(/-/g, '')}-${digest}`, generator: BENCHMARK_GENERATOR, createdAt, seeds: [...seeds], ...seedCheck(seeds), anchor: BENCHMARK_ANCHOR, episode: { ...BENCHMARK_DEFAULTS, ...episode }, frozen, modelSource: withModel ? model : null, tritonParity: parity, review: reviewConfig, configs: agg, limitations: benchmarkLimitations(readModelCard()) };
  if (write) { mkdirSync(reportsDir, { recursive: true }); writeFileSync(path.join(reportsDir, `${report.reportId}.json`), `${JSON.stringify(report, null, 1)}\n`); }
  return report;
}
