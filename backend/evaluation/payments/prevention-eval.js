// backend/evaluation/payments/prevention-eval.js
/**
 * Offline prevention evaluation (plan P2 rulings 17-18; R4). Evaluation-only (may read labels). Each seed's plan is replayed
 * through the REAL ingestion with the REAL prevention pipeline attached, on a private in-memory query db and a private
 * in-memory PolicyRegistry (enforced: every TS-PAY policy at block; as_configured: the pack's own modes) with private
 * kill-switch-off controls; no reviewer, no audit. A required 3-D Secure challenge on a checkout the issuer did not challenge
 * is answered with the issuer simulator's own response tables by holder, seeded per checkout; an attempted outcome stands.
 * Nothing touches Postgres, Kafka, Redis or an LLM. $0.
 * The pipeline's circuit breaker is disabled explicitly (OFFLINE_BREAKER: no queue bound, no slow-step trips) and the replay
 * still fails loudly (prevention_incomplete) if any checkout or settle was skipped, failed or timed out, so metrics are
 * never computed over skipped checkouts. Simulated holds are run-scoped, so each episode sees only its own holds.
 */
import { PolicyRegistry } from '../../agents/core/safety/policy-registry.js';
import { queryAllByRun } from '../../agents/core/account-security/fields.js';
import { preventionStateOf, liabilityOf } from '../../agents/core/payment-risk/actions.js';
import { FAILED_THREE_DS, LIABILITY_SHIFT_OUTCOMES } from '../../agents/core/payment-risk/vocabulary.js';
import { createRng } from '../../services/ato/simulator/rng.js';
import { PAYMENTS_POLICIES, PAYMENTS_POLICY_IDS as P } from '../../services/payments/policies/payments-pack.js';
import { createPaymentsPrevention, BREAKER_DEFAULTS } from '../../services/payments/prevention.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { OWNER_3DS, IMPOSTOR_3DS } from '../../services/payments/simulator/issuer.js';
import { replayPaymentsPlan, REPLAY_PREVENTION_TIMEOUT_MS } from './replay.js';
import { planFor } from './datasets.js';
import { EVAL_SECRET } from './seeds.js';
import { preventionMetrics } from './prevention-metrics.js';

export const POSTURES = Object.freeze(['as_configured', 'enforced']);
/** Fixed disclosures carried in every evaluation output (review I1, M3, M4): `<code>: <text>`. */
export const PREVENTION_DISCLOSURES = Object.freeze([
  '3ds_counterfactual_label_derived: a TS-PAY-3DS challenge the issuer did not run is answered with the issuer simulator\'s response tables, selected by the ground-truth label (owner for benign and friendly_fraud, impostor otherwise); every TS-PAY-3DS block, benign challenge failure and passed-challenge liability shift from such a challenge is simulated, not observed. Blocked figures are split into *Observed* (decline or hold executed by the policy itself, or an issuer-run challenge) and *Simulated*.',
  'as_configured_would_have: under as_configured every TS-PAY policy is in shadow, so its review load, reviewUsd and would-have stops are would-have records; nothing was queued, challenged or stopped.',
  'ato_linked_spend_own_card_impostor_table: the simulator issues every attack checkout as impostor, including ato_linked_spend on the attacker\'s own prepaid card; the counterfactual follows it, which is optimistic for own-card spend.'
]);
export const PRIVATE_CONTROLS = Object.freeze({ isKillSwitchOn: () => false });
/** The breaker can never skip an offline checkout: no queue bound, no trip on slow or failed steps (failures still fail the
 *  replay through assertPreventionComplete). */
export const OFFLINE_BREAKER = Object.freeze({ ...BREAKER_DEFAULTS, slowMs: REPLAY_PREVENTION_TIMEOUT_MS, failuresToOpen: Infinity, maxQueueDepth: Infinity });
const FAILED = new Set(FAILED_THREE_DS);
const PASSED = new Set(LIABILITY_SHIFT_OUTCOMES);
const STOP_STATES = new Set(['declined', 'held']);

function memoryPolicyStore() {
  const rows = new Map();
  return { loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
}

export async function privateRegistry(posture) {
  if (!POSTURES.includes(posture)) throw new Error(`unknown posture ${posture}`);
  const reg = new PolicyRegistry({ store: memoryPolicyStore() });
  await reg.init();
  for (const def of PAYMENTS_POLICIES) await reg.register(posture === 'enforced' ? { ...def, mode: 'block' } : def);
  return reg;
}

/** Benign checkouts and friendly fraud are made by the card holder; every other pattern by an impostor. */
export const holderOf = (pattern) => (pattern === null || pattern === 'friendly_fraud' ? 'owner' : 'impostor');

export function outcomeRow({ checkout, actions, pattern, seed }) {
  const executed = actions.filter(a => a.outcome === 'executed');
  const state = preventionStateOf(executed);
  const issuer = checkout.issuer ?? null;
  const issuerApproved = issuer?.decision === 'approved';
  let challenge = null;
  let challengeSimulated = false;
  const stoppedByState = STOP_STATES.has(state);
  if (executed.some(a => a.action === 'require_3ds')) {
    const actual = typeof issuer?.threeDS === 'string' ? issuer.threeDS : null;
    if (actual && actual !== 'not_attempted') challenge = actual;
    // Review M2: never simulate a challenge on a checkout already declined / held, or one the issuer did not authorise.
    else if (issuerApproved && !stoppedByState) { challenge = createRng(`pay-3ds:${seed}:${checkout.checkoutId}`).weighted(holderOf(pattern) === 'owner' ? OWNER_3DS : IMPOSTOR_3DS); challengeSimulated = true; }
  }
  const stoppedByChallenge = !stoppedByState && FAILED.has(challenge);
  const stopped = stoppedByState || stoppedByChallenge;
  const authorized = issuerApproved && !stopped;
  const carrier = !authorized ? 'none' : PASSED.has(challenge) ? 'issuer' : liabilityOf(issuer).carrier;
  const fired3ds = actions.some(a => a.action === 'require_3ds');
  const reviewAction = actions.find(a => a.action === 'manual_review') ?? null;
  return {
    checkoutId: checkout.checkoutId, pattern, amount: Number.isFinite(checkout.amount) ? checkout.amount : 0, issuerApproved,
    fired: actions.map(a => ({ policyId: a.policyId, outcome: a.outcome })), state, challenge, challengeSimulated,
    challengeRequired: fired3ds, netNewChallenge: fired3ds && (!issuer || issuer.threeDS === 'not_attempted'),
    review: reviewAction !== null && !stopped, reviewOutcome: reviewAction && !stopped ? reviewAction.outcome : null, stopped,
    stoppedBy: stoppedByState ? (executed.find(a => a.preventionState === state)?.policyId ?? null) : stoppedByChallenge ? P.THREE_DS : null,
    // Review I1: 'simulated' when the stop rests on the label-selected counterfactual challenge, else 'observed'.
    blockBasis: !stopped ? null : stoppedByChallenge && challengeSimulated ? 'simulated' : 'observed',
    authorized, carrier
  };
}

/** One seed, one posture: { seed, runId, rows, skipped (simulator patterns not planned), prevention (pipeline status) }. */
export async function runEpisode({ seed, posture, config, dataset = {} }) {
  const { plan, fixture } = planFor(seed, dataset);
  const registry = await privateRegistry(posture);
  const { getDb, prevention } = await replayPaymentsPlan({
    plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows,
    prevention: ({ getDb: g, clock }) => createPaymentsPrevention({ getDb: g, getRegistry: () => registry, getControls: () => PRIVATE_CONTROLS, getAudit: () => null, reviewer: null, config, clock, log: () => {}, breaker: OFFLINE_BREAKER })
  });
  const checkouts = (await queryAllByRun(getDb(), 'pay_checkouts', plan.runId)).filter(c => c.eventId);
  const byCheckout = new Map();
  for (const a of await queryAllByRun(getDb(), 'pay_actions', plan.runId)) { if (!byCheckout.has(a.checkoutId)) byCheckout.set(a.checkoutId, []); byCheckout.get(a.checkoutId).push(a); }
  const patternOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const rows = checkouts.sort((x, y) => x.ts.localeCompare(y.ts) || x.checkoutId.localeCompare(y.checkoutId))
    .map(c => outcomeRow({ checkout: c, actions: (byCheckout.get(c.checkoutId) || []).sort((x, y) => x.policyId.localeCompare(y.policyId)), pattern: patternOf.get(c.checkoutId) ?? null, seed }));
  return { seed, runId: plan.runId, rows, skipped: plan.skipped, prevention };
}

export async function runPosture({ seeds, posture, config, dataset = {} }) {
  const perSeed = [];
  const all = [];
  for (const seed of seeds) {
    const ep = await runEpisode({ seed, posture, config, dataset });
    all.push(...ep.rows);
    perSeed.push({ seed, metrics: preventionMetrics(ep.rows), skipped: ep.skipped });
  }
  return { metrics: preventionMetrics(all), perSeed, skipped: perSeed.flatMap(p => p.skipped.map(x => `${p.seed}:${x.pattern}:${x.reason}`)) };
}
