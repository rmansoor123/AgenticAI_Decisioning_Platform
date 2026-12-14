// backend/evaluation/ato/prevention-eval.js
/**
 * Enforced-posture prevention evaluation (R5; plan ATO-2 rulings 9, 17). Free and offline: a seeded plan is replayed
 * through the real ingestion + prevention on a private in-memory db (Task 3 replay), with a PRIVATE in-memory policy
 * registry holding only the ATO pack (shadow as configured, or block for every policy when enforced) and private
 * in-memory controls with the kill switch off (the executor forces shadow without readable controls). The simulator
 * step-up responder answers every issued challenge (it reads the plan's labels; this tree may). The agent review is off
 * (no LLM): grey events decide on the score. Nothing reads or writes safety_policies, a live table, Kafka or an LLM.
 * The executor and pipeline never see ground truth: only summarizePrevention (the metric layer) reads the labels.
 * /evaluate events (AEV-EVAL- ids) are excluded from every metric. Reports carry counts and rates only. Oracle precision
 * uses simulator ground truth: it is reported here only and never feeds gates. The plan was generated without defences,
 * so attacker events after a stop still arrive; they count as prevented.
 */
import { PolicyRegistry } from '../../agents/core/safety/policy-registry.js';
import { ATO_PACK } from '../../services/ato/policies/ato-pack.js';
import { createAtoPrevention } from '../../services/ato/prevention.js';
import { createStepUpResponder } from '../../services/ato/simulator/step-up-responder.js';
import { CAMPAIGN_TYPES, ALL_CAMPAIGN_TYPES } from '../../services/ato/simulator/plan.js';
import { createInfraHasher } from '../../agents/core/account-security/infra-hash.js';
import { InfraCounters } from '../../agents/core/account-security/infra-counters.js';
import { CampaignService } from '../../services/ato/campaigns/service.js';
import { CampaignStore } from '../../services/ato/campaigns/store.js';
import { CAMPAIGN_CONFIG } from '../../services/ato/campaigns/config.js';
import { MemoryCounterStore } from '../shared/memory-counter-store.js';
import { MemoryCampaignGraph } from '../shared/memory-campaign-graph.js';
import { ModelScorer } from '../../services/ato/model/model-scorer.js';
import { campaignOutcomes } from './campaign-outcomes.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { replayPlan, REPLAY_BANDS } from './replay.js';
import { planFor, DATASET_DEFAULTS, ACCOUNT_TAKEOVER_TYPES } from './datasets.js';
import { EVALUATE_EVENT_PREFIX as EVAL_EVENT_PREFIX } from '../../services/ato/constants.js';

export const POSTURES = Object.freeze(['as_configured', 'enforced']);
export const WATCH_MODES = Object.freeze(['none', 'all']);
export const CAMPAIGN_BOOST_MODES = Object.freeze(['off', 'on']);
/** Evaluation-only infrastructure secret (never used live; the live secret comes from the environment). */
export const EVAL_INFRA_SECRET = 'ato-evaluation-only-infrastructure-secret-v1';
/** Who answered a challenge: the legitimate seller, or the attack type behind the challenged event. */
export const ACTOR_CLASSES = Object.freeze(['legitimate', ...CAMPAIGN_TYPES]);
export { EVAL_EVENT_PREFIX };   // defined once in services/ato/constants.js (final fix m2)
const STATUSES = Object.freeze(['ISSUED', 'PASSED', 'FAILED', 'EXPIRED']);
/** Private controls: kill switch off, so the private registry's modes are what the executor applies. */
export const EVAL_CONTROLS = Object.freeze({ isKillSwitchOn: () => false });

const isEval = (id) => typeof id === 'string' && id.startsWith(EVAL_EVENT_PREFIX);
/** Shared evaluation helpers (defined once; the benchmark imports them, preflight D-m3). */
export const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
export const round = (x, d = 4) => (x === null || x === undefined ? null : Math.round(x * 10 ** d) / 10 ** d);
const zeroStatuses = () => Object.fromEntries(STATUSES.map(s => [s, 0]));
const assertPosture = (posture) => { if (!POSTURES.includes(posture)) throw new Error(`posture must be one of ${POSTURES.join(', ')}`); };

/** A private in-memory registry holding only the ATO pack: every policy at block (enforced) or shadow (as configured),
 *  unless `overrides` names a mode for a policy id (the benchmark sets TS-ATO-MODEL explicitly per configuration). */
export async function privateRegistry({ posture, overrides = {} }) {
  assertPosture(posture);
  const saved = new Map();
  const store = {
    loadAll: async () => [...saved.values()].map(p => structuredClone(p)),
    load: async (id) => (saved.has(id) ? structuredClone(saved.get(id)) : null),
    save: async (p) => { saved.set(p.policyId, structuredClone(p)); }
  };
  const registry = new PolicyRegistry({ store, audit: null });
  await registry.init();
  for (const def of ATO_PACK.policies) await registry.register({ ...def, mode: overrides[def.policyId] ?? (posture === 'enforced' ? 'block' : 'shadow') });
  return registry;
}

/** The metric layer (the only place ground truth is read). */
export function summarizePrevention({ plan, db, posture, decisions = null, watch = 'none', campaignBoost = 'off' }) {
  const labelOf = new Map();
  for (const l of plan.labels) for (const id of l.eventIds) labelOf.set(id, l);
  const planEvents = plan.events.filter(e => !isEval(e.eventId));
  const events = new Map(planEvents.map(e => [e.eventId, e]));
  const actions = rows(db, 'ato_actions').filter(a => !isEval(a.eventId));
  const holds = rows(db, 'ato_payout_holds').filter(h => !isEval(h.eventId));
  const challenges = rows(db, 'step_up_challenges').filter(c => !isEval(c.eventId));
  const cases = rows(db, 'cases').filter(c => !isEval(c.entityId));
  const attackedSellers = new Set(plan.labels.map(l => l.sellerId));
  const benign = (eventId) => !labelOf.has(eventId);
  const amountOf = (eventId) => events.get(eventId)?.amount || 0;

  const byPolicy = {};
  for (const a of actions) { const p = (byPolicy[a.policyId] ||= {}); p[a.outcome] = (p[a.outcome] || 0) + 1; }

  const benignLogins = planEvents.filter(e => e.type === 'LOGIN_SUCCESS' && benign(e.eventId)).length;
  const appliedOn = (action, pred) => actions.filter(a => a.action === action && a.outcome === 'applied' && pred(a.eventId));
  const benignStepUps = appliedOn('STEP_UP', benign).length;
  const benignHoldRows = holds.filter(h => benign(h.eventId));
  // What each policy would do (or did) to legitimate activity, whatever the mode: the friction enforcing would cost.
  const benignActions = actions.filter(a => benign(a.eventId));
  const wouldBeHolds = benignActions.filter(a => a.action === 'PAYOUT_HOLD');
  const friction = {
    stepUpsPer1000BenignLogins: benignLogins ? round((benignStepUps / benignLogins) * 1000, 2) : null,
    benignStepUps,
    benignStepUpFailures: challenges.filter(c => c.status === 'FAILED' && benign(c.eventId)).length,
    benignRevokes: appliedOn('REVOKE_SESSION', benign).length,
    benignHolds: benignHoldRows.length,
    benignHeldUsd: benignHoldRows.reduce((t, h) => t + (h.amount || 0), 0),
    // Task 10 carry: bank-change action RECORDS (not user burden: step-up dedupes per session, so a boost step-up on an
    // earlier event can absorb a later bank-change's). Benign BANK_CHANGED events, and how many have any action record.
    bankChange: {
      benignEvents: planEvents.filter(e => e.type === 'BANK_CHANGED' && benign(e.eventId)).length,
      benignWithAction: new Set(benignActions.filter(a => a.eventType === 'BANK_CHANGED').map(a => a.eventId)).size,
      wouldBeStepUps: benignActions.filter(a => a.eventType === 'BANK_CHANGED' && a.action === 'STEP_UP').length
    },
    falseLockCases: cases.filter(c => c.recommendedAction === 'LOCK' && !attackedSellers.has(c.sellerId)).length,
    wouldBe: {
      stepUps: benignActions.filter(a => a.action === 'STEP_UP').length,
      revokes: benignActions.filter(a => a.action === 'REVOKE_SESSION').length,
      holds: wouldBeHolds.length,
      heldUsd: wouldBeHolds.reduce((t, a) => t + amountOf(a.eventId), 0),
      locksOnBenignSellers: actions.filter(a => a.action === 'LOCK' && !attackedSellers.has(a.sellerId)).length
    }
  };

  const challengeStage = (c) => actions.find(a => a.challengeId === c.challengeId)?.killChainStage ?? 'NONE';
  const heldEvents = new Set(holds.map(h => h.eventId));
  const byType = {};
  let heldUsd = 0;
  let stoppedPayoutUsd = 0;
  let attackPayoutUsd = 0;
  for (const l of plan.labels) {
    const t = (byType[l.attackType] ||= { labels: 0, withCashout: 0, stoppedBeforeCashout: 0, firstStopStages: {} });
    t.labels++;
    const mine = new Set(l.eventIds);
    const payouts = l.eventIds.map(id => events.get(id)).filter(e => e?.type === 'PAYOUT_REQUESTED');
    attackPayoutUsd += payouts.reduce((s, e) => s + (e.amount || 0), 0);
    heldUsd += holds.filter(h => mine.has(h.eventId)).reduce((s, h) => s + (h.amount || 0), 0);
    // Session kills: an applied revocation or a failed step-up (which revokes the session). A failed step-up gates the
    // event it was issued on; a revocation decided on the payout request itself does not un-request that payout.
    const kills = [
      ...actions.filter(a => mine.has(a.eventId) && a.outcome === 'applied' && a.action === 'REVOKE_SESSION').map(a => ({ ts: a.ts, stage: a.killChainStage, eventId: a.eventId, gatesOwnEvent: false })),
      ...challenges.filter(c => mine.has(c.eventId) && c.status === 'FAILED').map(c => ({ ts: c.issuedAt, stage: challengeStage(c), eventId: c.eventId, gatesOwnEvent: true }))
    ];
    const killedBefore = (e) => kills.some(k => k.ts <= e.ts && (k.eventId !== e.eventId || k.gatesOwnEvent));
    const holdStops = actions.filter(a => mine.has(a.eventId) && a.outcome === 'applied' && a.action === 'PAYOUT_HOLD').map(a => ({ ts: a.ts, stage: a.killChainStage }));
    const stops = [...kills, ...holdStops].sort((a, b) => a.ts.localeCompare(b.ts));
    if (stops.length) t.firstStopStages[stops[0].stage] = (t.firstStopStages[stops[0].stage] || 0) + 1;
    if (payouts.length) {
      t.withCashout++;
      // A payout is stopped when it is held itself, or the attacker's session was killed at or before it (see
      // killedBefore). The label is stopped before cash-out only when every one of its payouts was.
      const stopped = payouts.filter(e => heldEvents.has(e.eventId) || killedBefore(e));
      stoppedPayoutUsd += stopped.reduce((s, e) => s + (e.amount || 0), 0);
      if (stopped.length === payouts.length) t.stoppedBeforeCashout++;
    }
  }
  const accountTakeover = { labels: 0, withCashout: 0, stoppedBeforeCashout: 0 };
  for (const type of ACCOUNT_TAKEOVER_TYPES) {
    const t = byType[type];
    if (!t) continue;
    accountTakeover.labels += t.labels; accountTakeover.withCashout += t.withCashout; accountTakeover.stoppedBeforeCashout += t.stoppedBeforeCashout;
  }

  let effectiveBands = null;
  if (decisions) {
    const benignDecisions = decisions.filter(d => !isEval(d.eventId) && benign(d.eventId));
    const high = benignDecisions.filter(d => d.band === 'high').length;
    const grey = benignDecisions.filter(d => d.band === 'grey').length;
    effectiveBands = { watch, benignDecided: benignDecisions.length, benignHigh: high, benignHighRate: benignDecisions.length ? round(high / benignDecisions.length) : null, benignGrey: grey, benignGreyRate: benignDecisions.length ? round(grey / benignDecisions.length) : null };
  }

  const hitDecisions = (decisions || []).filter(d => !isEval(d.eventId) && d.campaignHits?.length);
  const allCampaigns = rows(db, 'ato_campaigns');
  const outcomes = campaignOutcomes(allCampaigns, plan.labels);
  const benignHitSellers = new Set(hitDecisions.filter(d => benign(d.eventId)).map(d => events.get(d.eventId)?.sellerId).filter(Boolean));
  const campaigns = {
    boost: campaignBoost, hitEvents: hitDecisions.length,
    benignHitEvents: hitDecisions.filter(d => benign(d.eventId)).length, attackHitEvents: hitDecisions.filter(d => !benign(d.eventId)).length,
    benignHitAccounts: benignHitSellers.size,
    detected: allCampaigns.length, benignMembers: outcomes.benignMembersInCampaigns,
    attackCampaigns: outcomes.attackCampaigns, falseCampaigns: outcomes.falseCampaigns, mixedCampaigns: outcomes.mixedCampaigns
  };

  const oraclePrecision = {};
  for (const a of actions) {
    if (posture === 'enforced' ? !['applied', 'case_opened'].includes(a.outcome) : a.outcome !== 'would_have') continue;
    const o = (oraclePrecision[a.policyId] ||= { actions: 0, onAttack: 0, precision: null });
    o.actions++;
    if (labelOf.has(a.eventId)) o.onAttack++;
  }
  for (const o of Object.values(oraclePrecision)) o.precision = o.actions ? round(o.onAttack / o.actions) : null;

  const total = zeroStatuses();
  const byActor = {};
  const pushOnFatigue = { challenges: 0, passed: 0 };
  for (const c of challenges) {
    const actor = labelOf.get(c.eventId)?.attackType ?? 'legitimate';
    total[c.status] = (total[c.status] || 0) + 1;
    const s = (byActor[actor] ||= zeroStatuses());
    s[c.status] = (s[c.status] || 0) + 1;
    if (actor === 'mfa_fatigue' && c.method === 'push') { pushOnFatigue.challenges++; if (c.status === 'PASSED') pushOnFatigue.passed++; }
  }

  return {
    seed: plan.seed, posture, events: planEvents.length, benignLogins,
    actions: { byPolicy },
    challenges: { total, byActor },
    friction,
    effectiveBands,
    campaigns,
    attacks: { byType, accountTakeover, heldUsd, stoppedPayoutUsd, attackPayoutUsd },
    oraclePrecision,
    // Task 6 ruling: a push step-up does not stop MFA fatigue (the victim already approves pushes), so these pass.
    limitations: { mfaFatiguePushStepUp: pushOnFatigue }
  };
}

/** In-process campaign detection for an offline episode: memory counters and graph, the episode's own db, ticks on
 *  simulated time (every graph.intervalMs, starting activeMinutes before the live window: earlier ticks cannot affect an
 *  ACTIVE campaign). */
export function episodeCampaigns({ plan, config = CAMPAIGN_CONFIG }) {
  const g = config.graph;
  let nowMs = Date.parse(plan.windows.liveFrom);
  let nextTick = nowMs - g.activeMinutes * 60000;
  let service = null;
  let lastT = -Infinity;
  return {
    attach: ({ getDb, ingestion }) => {
      const hasher = createInfraHasher(EVAL_INFRA_SECRET);
      const counters = new InfraCounters({ store: new MemoryCounterStore(), hasher, config, accountField: 'sellerId' });
      service = new CampaignService({ getDb, counters, hasher, graph: new MemoryCampaignGraph(), store: new CampaignStore({ getDb }), config, clock: () => nowMs, log: () => {} });
      ingestion.setCampaigns(service);
    },
    // Events must arrive in non-decreasing ts order (replayPlan ingests in plan order); simulated time never goes back.
    onBeforeEvent: async (value) => {
      const t = Date.parse(value.ts);
      if (t < lastT) throw Object.assign(new Error('episodeCampaigns: events must be replayed in non-decreasing time order'), { code: 'campaign_time_regressed' });
      while (service && t >= nextTick) { nowMs = nextTick; await service.tick(); nextTick += g.intervalMs; }
      nowMs = t;
      lastT = t;
    }
  };
}

export async function evaluatePrevention({ seed, posture = 'enforced', weights = ATO_WEIGHTS, bands = REPLAY_BANDS, sellers = DATASET_DEFAULTS.sellers, minutes = DATASET_DEFAULTS.minutes, historyDays = DATASET_DEFAULTS.historyDays, watch = 'none', campaignBoost = 'off', ring = false, model = null }) {   // model: { meta, backend } (offline backend, e.g. lookupBackend); null = no model step
  assertPosture(posture);
  if (!WATCH_MODES.includes(watch)) throw new Error(`watch must be one of ${WATCH_MODES.join(', ')}`);
  if (!CAMPAIGN_BOOST_MODES.includes(campaignBoost)) throw new Error(`campaignBoost must be one of ${CAMPAIGN_BOOST_MODES.join(', ')}`);
  const decisions = [];
  const plan = planFor(seed, { sellers, minutes, historyDays, ...(ring ? { campaigns: ALL_CAMPAIGN_TYPES } : {}) });
  const campaigns = campaignBoost === 'on' ? episodeCampaigns({ plan }) : null;
  const registry = await privateRegistry({ posture });
  const responder = createStepUpResponder({ labels: plan.labels, seed });
  const clock = () => Date.parse(plan.windows.anchor);
  const { db } = await replayPlan({
    plan, weights, bands, clock, onBeforeEvent: campaigns?.onBeforeEvent ?? null,
    beforeIngest: async ({ getDb, ingestion }) => {
      if (campaigns) campaigns.attach({ getDb, ingestion });
      if (model) ingestion.setModel(new ModelScorer({ meta: model.meta, backend: model.backend, timeoutMs: 2000 }));
      if (watch === 'all') {   // every seller is in its post-unlock watch for the whole window
        const until = new Date(Date.parse(plan.windows.anchor) + 14 * 86400000).toISOString();
        for (const r of await getDb().getAll('seller_identities', 100000, 0)) await getDb().update('seller_identities', 'seller_id', r.data.sellerId, { ...r.data, watchUntil: until });
      }
      const prevention = createAtoPrevention({
        getDb, getRegistry: () => registry, getAudit: () => null, getControls: () => EVAL_CONTROLS, clock, log: () => {},
        onDecision: (event, { band, campaignHits }) => decisions.push({ eventId: event.eventId, band, campaignHits }),
        onChallengeIssued: async (challenge) => {
          const { outcome, delayMs } = responder.respond(challenge);
          await prevention.stepUp.resolve(challenge.challengeId, outcome, new Date(Date.parse(challenge.issuedAt) + delayMs).toISOString());
        }
      });
      ingestion.setPrevention(prevention);
    }
  });
  return summarizePrevention({ plan, db, posture, decisions, watch, campaignBoost });
}
