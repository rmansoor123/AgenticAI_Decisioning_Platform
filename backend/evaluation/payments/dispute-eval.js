// backend/evaluation/payments/dispute-eval.js
/**
 * Offline dispute evaluation (plan P3 Task 13, R6, ruling 16). Per seed: the plan's checkouts are replayed through the REAL
 * ingestion on a private memory db (replay.js); its planned chargebacks then go through the REAL dispute service (intake,
 * evidence, manual packet, sweep) with the REAL simulated issuer decider (the shared EVIDENCE_WEIGHTS), the memory ledger
 * double, no risk events, no drafter, no audit, on a controlled clock (EVAL_DAY_MS per simulated day, chargebacks from one
 * day after the anchor). Two analyst policies: submit_manual (approve + submit the manual packet at once) and accept_all.
 * Metrics by simulator pattern (evaluation code may read labels; production attribution never does, ruling 8) and by
 * reason category. Every won / lost outcome is decided by the SIMULATED issuer; the report splits those amounts from the
 * deterministic ones (R6) and carries its disclosures and known limits. Nothing is selected (ruling 16). Nothing touches
 * Postgres, Kafka, Redis or an LLM. An episode with a failed follow-up, a truncated sweep or an unfinished dispute fails
 * loudly (code dispute_eval_incomplete): metrics are never produced over a partial pipeline. A STRICT evaluation (every run
 * that writes a file: --held-out, --write; fix I2) also fails when a planned chargeback was refused at intake, waited as
 * `received`, was flagged with an attention code or is missing from the rows (assertEpisodeComplete).
 * Coverage padding (fix I1): the simulator forces one legitimate chargeback per reason category missing on a plan (plan rows
 * marked `coverage: true`, never in the event). Per pattern the report gives the rate with and without them and the padded
 * count; padded rows stay in the strength and win-rate cells (they are real chargebacks through the real pipeline).
 */
import { planFor } from './datasets.js';
import { replayPaymentsPlan } from './replay.js';
import { EVAL_SECRET } from './seeds.js';
import { createMemoryLedger } from './memory-ledger.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { ISSUER_TOPIC } from '../../services/payments/constants.js';
import { normalizeDisputeEvent } from '../../agents/core/payment-risk/dispute-event.js';
import { REASON_CATEGORIES, isTerminal } from '../../agents/core/payment-risk/disputes.js';
import { usdOf } from '../../agents/core/payment-risk/actions.js';
import { isKnownReason, REASONS_VERSION } from '../../services/payments/disputes/reasons.js';
import { PaymentsLedger } from '../../services/payments/disputes/ledger-adapter.js';
import { LossService, LOSS_SOURCES, LOSS_BASES } from '../../services/payments/disputes/losses.js';
import { EvidenceBuilder } from '../../services/payments/disputes/evidence.js';
import { EVIDENCE_WEIGHTS, EVIDENCE_WEIGHTS_VERSION } from '../../services/payments/disputes/evidence-config.js';
import { DisputeService } from '../../services/payments/disputes/dispute-service.js';
import { EvidenceStore, LossStore } from '../../services/payments/disputes/stores.js';
import { createSimulatedIssuerDecider, ISSUER_DECISION_MODEL } from '../../services/payments/simulator/issuer-decision.js';
import { DISPUTE_RATES } from '../../services/payments/simulator/disputes.js';

export const ANALYST_POLICIES = Object.freeze(['submit_manual', 'accept_all']);
export const DISPUTE_EVAL_DISCLOSURES = Object.freeze(['simulated_data_only', 'issuer_decisions_simulated', 'manual_packet_only_no_drafter', 'delivery_proof_unavailable_physical_goods', 'evidence_weights_and_decision_model_fixed_a_priori', 'benign_dispute_coverage_floor', 'credit_not_processed_strength_structural']);
/** Known limits carried into every report (R6; Task 9 M1 ruling). */
export const DISPUTE_EVAL_LIMITATIONS = Object.freeze([
  'Every won / lost outcome is decided by the simulated issuer (p(win) = min(0.9, 0.05 + 0.85 x strength), seeded roll); win rates measure the evidence model, not a real issuer.',
  'Only the deterministic manual packet is submitted: the LLM drafter is not exercised offline (no draft packet, no drafter cost).',
  'Analyst-edited packets are not evaluated. An edited packet can raise its strength by citing favorable facts a claim does not state (Task 9 M1), so simulated win rates for edited packets would be optimistic.',
  'Delivery proof is unavailable for physical goods (no fulfilment data is stored), which lowers strength for not-received claims.',
  'Losses are per simulated chargeback only (no fees); attribution by simulator pattern exists only in this offline evaluation.',
  'Each plan forces at least one legitimate chargeback per reason category (simulator coverage floor); the planned legitimate dispute rate is 0.006 per approved checkout, so the padded benign rate and the benign reason mix are inflated, most in the categories rare at that rate (fraud, credit_not_processed). Per pattern, coverageForced counts the padded chargebacks and perThousandApprovedNatural excludes them; padded chargebacks stay in the strength and win-rate cells.',
  'credit_not_processed packets can only earn strength from a posted refund, which the evaluation never posts: strength is 0 by construction and every win is the decision model\'s 0.05 floor on few cases.',
  'Under accept_all, meanStrength is the strength of the manual packet that was not submitted.'
]);
export const EVAL_DAY_MS = 60000;
const EVAL_ANALYST = Object.freeze({ reviewerId: 'eval-analyst' });
const REAL_DAY_MS = 24 * 60 * 60 * 1000;
/** Past every decision delay and response deadline (delay <= 25 days, response window <= 60 days). */
const SETTLE_DAYS = 120;
const iso = (ms) => new Date(ms).toISOString();
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const incomplete = (msg) => Object.assign(new Error(msg), { code: 'dispute_eval_incomplete' });
const bump = (m, k, n = 1) => { m[k] = (m[k] || 0) + n; return m; };

/** P4 Task 3 (additive): `disputeFilter(plannedDispute) -> boolean` selects which planned chargebacks are filed (default: all);
 *  the result gains `outcomes` (one per opened dispute, sorted by checkoutId) for the offline training labels. */
export async function runDisputeEpisode({ seed, policy, dataset = {}, serviceConfig = {}, disputeFilter = null }) {
  if (!ANALYST_POLICIES.includes(policy)) throw new Error(`unknown analyst policy ${policy}`);
  const { plan, fixture } = planFor(seed, dataset);
  const anchorMs = Date.parse(plan.windows.anchor);
  const clock = { t: anchorMs };
  const now = () => clock.t;
  const { getDb } = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, clock: now });
  const ledger = new PaymentsLedger({ getDb, ledger: createMemoryLedger(getDb), clock: now });
  const losses = new LossService({ getDb, ledger, riskEvents: null, clock: now, log: () => {} });
  const service = new DisputeService({
    getDb, ledger, losses, riskEvents: null, evidence: new EvidenceBuilder({ getDb, weights: EVIDENCE_WEIGHTS, clock: now }),
    decider: createSimulatedIssuerDecider({ weights: EVIDENCE_WEIGHTS }), drafter: null, weights: EVIDENCE_WEIGHTS, clock: now, log: () => {}, config: serviceConfig
  });
  const start = anchorMs + REAL_DAY_MS;
  const refused = {};
  let received = 0;
  const planned = disputeFilter ? plan.disputes.filter(disputeFilter) : plan.disputes;
  for (const d of planned) {
    const at = start + d.delayDays * EVAL_DAY_MS;
    clock.t = at;
    const n = normalizeDisputeEvent({ schemaVersion: 1, eventId: d.eventId, disputeRef: d.disputeRef, checkoutId: d.checkoutId, runId: plan.runId, simulated: true, network: d.network, reasonCode: d.reasonCode, amount: { value: d.amount, currency: 'USD' }, openedAt: iso(at), dueAt: iso(at + d.responseDays * EVAL_DAY_MS), dayMs: EVAL_DAY_MS }, { isKnownReason });
    if (!n.ok) throw new Error(`planned chargeback ${d.eventId} is invalid: ${n.reason}`);
    const r = await service.intake(n.event);
    if (r.status === 'received') { received++; continue; }
    if (r.status !== 'opened') { bump(refused, r.code ?? r.status); continue; }
    if (policy === 'accept_all') await service.accept({ disputeId: r.disputeId, reasonCode: 'not_worth_contesting', reviewer: EVAL_ANALYST });
    else {
      await service.approvePacket({ disputeId: r.disputeId, packetVersion: 1, reviewer: EVAL_ANALYST });
      await service.submit({ disputeId: r.disputeId, packetVersion: 1, reviewer: EVAL_ANALYST });
    }
  }
  clock.t = start + SETTLE_DAYS * EVAL_DAY_MS;
  await service.sweep();
  await service.sweep();
  const st = service.status();
  if (st.followUpFailed || st.sweepFailed || st.sweepTruncated) throw incomplete(`dispute episode ${plan.runId}/${policy} incomplete: ${JSON.stringify({ followUpFailed: st.followUpFailed, sweepFailed: st.sweepFailed, sweepTruncated: st.sweepTruncated, lastFailureCode: st.lastFailureCode })}`);

  const patternOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const pat = (checkoutId) => patternOf.get(checkoutId) ?? 'benign';
  const padded = new Set(plan.disputes.filter(d => d.coverage === true).map(d => d.checkoutId));
  const evidence = new Map((await new EvidenceStore({ getDb }).listByRun(plan.runId)).map(e => [e.disputeId, e]));
  const disputes = (await service.disputes.listByRun(plan.runId)).sort((a, b) => a.disputeId.localeCompare(b.disputeId));
  const unfinished = disputes.filter(d => !isTerminal(d.state) || d.followUpsDone !== true).length;
  if (unfinished) throw incomplete(`dispute episode ${plan.runId}/${policy} incomplete: ${unfinished} unfinished disputes`);
  const attention = {};
  for (const d of disputes) for (const c of d.attentionCodes || []) bump(attention, c);
  const rows = disputes.map(d => ({
    pattern: pat(d.checkoutId), coverage: padded.has(d.checkoutId), category: d.reasonCategory, state: d.state, decidedBy: d.outcome?.decidedBy ?? null, amountCents: d.amountCents,
    strength: d.submission?.strength ?? evidence.get(d.disputeId)?.manualStrength ?? null
  }));
  const approvedByPattern = {};
  for (const e of plan.events) if (e.topic === ISSUER_TOPIC && e.value.decision === 'approved') bump(approvedByPattern, pat(e.value.checkoutId));
  const lossRows = (await new LossStore({ getDb }).listByRun(plan.runId)).sort((a, b) => a.lossId.localeCompare(b.lossId)).map(l => ({ source: l.source, basis: l.basis, amountCents: l.amountCents, pattern: pat(l.checkoutId) }));
  const ledgerRows = [...(getDb().tables.get('financial_ledger')?.values() || [])].map(x => x.data);
  const cents = (pred) => ledgerRows.filter(pred).reduce((s, r) => s + Math.round(r.amount * 100), 0);
  // Balanced: debits equal credits, and SUSPENSE nets to zero once every dispute is terminal (A13).
  const suspenseNet = cents(r => r.accountType === 'SUSPENSE' && r.entryType === 'DEBIT') - cents(r => r.accountType === 'SUSPENSE' && r.entryType === 'CREDIT');
  const ledgerBalanced = cents(r => r.entryType === 'DEBIT') === cents(r => r.entryType === 'CREDIT') && suspenseNet === 0;
  const outcomes = disputes.map(d => ({ checkoutId: d.checkoutId, state: d.state, category: d.reasonCategory, coverage: padded.has(d.checkoutId), decidedBy: d.outcome?.decidedBy ?? null })).sort((a, b) => a.checkoutId.localeCompare(b.checkoutId));
  return { seed, runId: plan.runId, policy, planned: planned.length, approvedByPattern, rows, losses: lossRows, ledgerBalanced, refused, received, attention, outcomes };
}

/** Fix I2: a file-writing run needs every planned chargeback opened, decided and posted cleanly. */
export function assertEpisodeComplete(e) {
  const gaps = {};
  if (Object.keys(e.refused || {}).length) gaps.refused = e.refused;
  if (e.received) gaps.received = e.received;
  if (Object.keys(e.attention || {}).length) gaps.attention = e.attention;
  if (e.rows.length !== e.planned) gaps.rows = { planned: e.planned, evaluated: e.rows.length };
  if (!e.ledgerBalanced) gaps.ledgerBalanced = false;
  if (Object.keys(gaps).length) throw incomplete(`dispute_eval_incomplete: episode ${e.runId}/${e.policy} ${JSON.stringify(gaps)}`);
  return e;
}

const patternAcc = () => ({ approved: 0, chargebacks: 0, coverageForced: 0, decided: 0, won: 0, strengthSum: 0, strengthN: 0, lostCents: 0, acceptedCents: 0 });
const categoryAcc = () => ({ chargebacks: 0, coverageForced: 0, decided: 0, won: 0, strengthSum: 0, strengthN: 0 });

export function disputeMetrics(episodes) {
  const byPattern = {};
  const byCategory = Object.fromEntries(REASON_CATEGORIES.map(c => [c, categoryAcc()]));
  const decisions = { simulated_issuer: 0, deterministic: 0 };
  for (const e of episodes) for (const [p, n] of Object.entries(e.approvedByPattern)) (byPattern[p] ??= patternAcc()).approved += n;
  for (const e of episodes) for (const r of e.rows) {
    const p = (byPattern[r.pattern] ??= patternAcc());
    const c = (byCategory[r.category] ??= categoryAcc());
    for (const x of [p, c]) {
      x.chargebacks++;
      if (r.coverage) x.coverageForced++;
      if (r.decidedBy === 'simulated_issuer') { x.decided++; if (r.state === 'won') x.won++; }
      if (Number.isFinite(r.strength)) { x.strengthSum += r.strength; x.strengthN++; }
    }
    decisions[r.decidedBy === 'simulated_issuer' ? 'simulated_issuer' : 'deterministic']++;
    if (r.state === 'lost') p.lostCents += r.amountCents;
    if (r.state === 'accepted') p.acceptedCents += r.amountCents;
  }
  const finish = (x, pattern = null) => ({
    ...(pattern !== null ? {
      approved: x.approved, perThousandApproved: x.approved ? r4((x.chargebacks / x.approved) * 1000) : null,
      perThousandApprovedNatural: x.approved ? r4(((x.chargebacks - x.coverageForced) / x.approved) * 1000) : null,
      plannedPerThousand: Number.isFinite(DISPUTE_RATES[pattern]) ? r4(DISPUTE_RATES[pattern] * 1000) : null,
      lostUsd: usdOf(x.lostCents), acceptedUsd: usdOf(x.acceptedCents)
    } : {}),
    chargebacks: x.chargebacks, coverageForced: x.coverageForced, decided: x.decided, won: x.won, winRate: x.decided ? r4(x.won / x.decided) : null, meanStrength: x.strengthN ? r4(x.strengthSum / x.strengthN) : null
  });
  const losses = episodes.flatMap(e => e.losses);
  const total = (pred) => losses.filter(pred).reduce((s, l) => s + l.amountCents, 0);
  const merge = (key) => episodes.reduce((m, e) => { for (const [k, n] of Object.entries(e[key] || {})) bump(m, k, n); return m; }, {});
  return {
    byPattern: Object.fromEntries(Object.entries(byPattern).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, finish(v, k)])),
    byCategory: Object.fromEntries(Object.entries(byCategory).map(([k, v]) => [k, finish(v)])),
    losses: { totalUsd: usdOf(total(() => true)), bySource: Object.fromEntries(LOSS_SOURCES.map(s => [s, usdOf(total(l => l.source === s))])), byBasis: Object.fromEntries(LOSS_BASES.map(b => [b, usdOf(total(l => l.basis === b))])) },
    split: { simulatedDecisionUsd: usdOf(total(l => l.basis === 'simulated_issuer')), deterministicUsd: usdOf(total(l => l.basis !== 'simulated_issuer')), decisions },
    ledgerBalanced: episodes.every(e => e.ledgerBalanced),
    refused: merge('refused'),
    received: episodes.reduce((t, e) => t + (e.received || 0), 0),
    attention: merge('attention')
  };
}

export async function runDisputeEvaluation({ seeds, dataset = {}, strict = false }) {
  const policies = {};
  let complete = true;
  for (const policy of ANALYST_POLICIES) {
    const episodes = [];
    for (const seed of seeds) {
      const e = await runDisputeEpisode({ seed, policy, dataset });
      if (strict) assertEpisodeComplete(e);
      else { try { assertEpisodeComplete(e); } catch { complete = false; } }
      episodes.push(e);
    }
    policies[policy] = disputeMetrics(episodes);
  }
  return {
    reportVersion: 'pay-dispute-eval-v1', seeds: [...seeds], dayMs: EVAL_DAY_MS, complete,
    models: { reasons: REASONS_VERSION, evidenceWeights: EVIDENCE_WEIGHTS_VERSION, issuerDecision: ISSUER_DECISION_MODEL.version },
    policies, disclosures: [...DISPUTE_EVAL_DISCLOSURES], limitations: [...DISPUTE_EVAL_LIMITATIONS]
  };
}
