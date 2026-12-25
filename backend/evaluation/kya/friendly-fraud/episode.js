// backend/evaluation/kya/friendly-fraud/episode.js — one seed of the friendly-fraud evaluation (plan K4 Task 5), offline and free: the
// plan is played through the real ingress, verification, hand-over and Payments scoring (replay.js); then its disputes go through the real
// intake, evidence, manual packet and dispute service, the operators revoke their keys, and the real liability sweep proposes who
// should pay. One virtual clock, one minute per simulated day after the purchases. No drafter: the manual packet is what is submitted.
// This file and its tests are the only place where KYA code meets Payments' disputes (domain-separation.test.js).
// Anything missing, refused or undecided makes the episode incomplete: it then gives no row at all.
import { readFileSync } from 'fs';
import { isAgentFact, agentEvidenceVerdict, citedFactIds } from '../../../agents/core/payment-risk/representment.js';
import { PaymentsDisputeIngestion } from '../../../services/payments/disputes/dispute-ingestion.js';
import { DisputeService } from '../../../services/payments/disputes/dispute-service.js';
import { EvidenceBuilder } from '../../../services/payments/disputes/evidence.js';
import { EVIDENCE_WEIGHTS, EVIDENCE_WEIGHTS_VERSION } from '../../../services/payments/disputes/evidence-config.js';
import { EvidenceStore } from '../../../services/payments/disputes/stores.js';
import { LossService } from '../../../services/payments/disputes/losses.js';
import { PaymentsLedger } from '../../../services/payments/disputes/ledger-adapter.js';
import { createAgentDisputeReader } from '../../../services/payments/disputes/agent-dispute-view.js';
import { createSimulatedIssuerDecider, decisionRoll, winProbability, ISSUER_DECISION_MODEL } from '../../../services/payments/simulator/issuer-decision.js';
import { createMemoryLedger } from '../../payments/memory-ledger.js';
import { safeErrorCode } from '../../../services/kya/constants.js';
import { startLiability } from '../../../services/kya/liability/boot.js';
import { liabilityIdFor } from '../../../services/kya/liability/service.js';
import { LIABILITY_RULES_VERSION } from '../../../agents/core/agent-identity/liability.js';
import { httpTransport } from '../../../services/kya/simulator/agent-client.js';
import { clockWithEvents, credentialEventsOf, createKeyRevoker } from '../../../services/kya/simulator/aftermath.js';
import { disputeEventFor } from '../../../services/kya/simulator/dispute-event.js';
import { simRunIdFor } from '../../../services/kya/simulator/ids.js';
import { KEY_EVENT_DAYS, planK4Run, resolveDisputes } from '../../../services/kya/simulator/plan-k4.js';
import { outcomeProblem } from '../../../services/kya/simulator/runner.js';
import { problemCounts } from '../../../services/kya/simulator/score.js';
import { replayKyaPlan } from '../replay.js';
import { KYA_EVAL_ANCHOR, assertK4Seed } from '../seeds.js';
import { RECOGNITION_LEVELS, pairedDecision } from './paired-decision.js';

export const EPISODE_MINUTES = 20;
export const EPISODE_DAY_MS = 60000;
const REAL_DAY_MS = 86400000;
/** Past the last dispute, its response window and the issuer's decision. */
const SETTLED_DAYS = 120;
const PATIENT_MS = 60000;
const ANALYST = Object.freeze({ reviewerId: 'kya-eval-analyst' });
const TERMINAL = Object.freeze(['won', 'lost']);
const incomplete = (reasons) => Object.assign(new Error('episode_incomplete'), { code: 'episode_incomplete', reasons: [...new Set(reasons)].sort() });
const reasonsOf = (problems) => Object.keys(problemCounts(problems));

/** What decides besides the code of this folder: named in the seal of the frozen config. */
export const versionsInUse = () => ({ rules: LIABILITY_RULES_VERSION, weights: EVIDENCE_WEIGHTS_VERSION, issuerModel: ISSUER_DECISION_MODEL.version });
export const PHRASE_FILES = Object.freeze(['services/payments/config/dispute-agent-evidence-v1.json', 'services/payments/config/dispute-evidence-v1.json']);
export const readBackendFile = (f) => readFileSync(new URL(`../../../${f}`, import.meta.url));

/** Payments' disputes on the replay's database, asking KYA's evidence as the gateway wires it. */
function startDisputes({ getDb, clock, evidence, log }) {
  const ledger = new PaymentsLedger({ getDb, ledger: createMemoryLedger(getDb), clock });
  const losses = new LossService({ getDb, ledger, riskEvents: null, clock, log });
  const service = new DisputeService({
    getDb, ledger, losses, riskEvents: null, evidence: new EvidenceBuilder({ getDb, agentEvidence: (q) => evidence.forRepresentment(q), agentEvidenceTimeoutMs: PATIENT_MS, clock }),
    decider: createSimulatedIssuerDecider(), drafter: null, clock, log
  });
  return { service, ingestion: new PaymentsDisputeIngestion({ service, log }) };
}
/** Debits equal credits, and nothing is left in suspense once every dispute is decided. */
function isBalanced(rows) {
  const cents = (ok) => rows.filter(ok).reduce((n, r) => n + Math.round(r.amount * 100), 0);
  const of = (entryType, accountType) => cents(r => r.entryType === entryType && (!accountType || r.accountType === accountType));
  return of('DEBIT') === of('CREDIT') && of('DEBIT', 'SUSPENSE') === of('CREDIT', 'SUSPENSE');
}

/** Files, answers and settles the disputes day by day -> { rows, events }. */
async function playDisputes({ plan, disputes, getDb, clock, setClock, origin, startMs, liability, log }) {
  const problems = [];
  const { service, ingestion } = startDisputes({ getDb, clock, evidence: liability.evidence, log });
  const revoke = createKeyRevoker(plan, { origin, send: httpTransport(origin), now: clock });
  const events = []; const opened = new Map(); const atIntake = new Map();
  const caseOf = async (disputeId) => { const c = await liability.service.store.get(liabilityIdFor(disputeId)); return c ? { party: c.proposal.party, rule: c.proposal.rule } : null; };
  for (let day = KEY_EVENT_DAYS.before; day <= KEY_EVENT_DAYS.after; day++) {
    setClock(startMs + day * EPISODE_DAY_MS);
    for (const e of plan.keyEvents.filter(x => x.day === day)) await revoke(e);
    const today = disputes.filter(d => d.delayDays === day);
    for (const d of today) {
      const event = disputeEventFor({ runId: plan.runId, dispute: d, openedMs: clock(), dayMs: EPISODE_DAY_MS });
      events.push(event);
      const { status, code, disputeId } = await ingestion.ingest(event);
      if (status !== 'opened') { problems.push(`${d.disputeRef}:dispute_refused:${code ?? status}`); continue; }
      opened.set(d.disputeRef, disputeId);
      await service.approvePacket({ disputeId, packetVersion: 1, reviewer: ANALYST });
      await service.submit({ disputeId, packetVersion: 1, reviewer: ANALYST });
    }
    await liability.service.sweep();
    for (const d of today) if (opened.has(d.disputeRef)) atIntake.set(d.disputeRef, await caseOf(opened.get(d.disputeRef)));
    await service.sweep();
  }
  setClock(startMs + SETTLED_DAYS * EPISODE_DAY_MS);
  await service.sweep(); await service.sweep();
  await liability.service.sweep();

  const st = service.status(); const ls = liability.service.status();
  if (st.followUpFailed || st.sweepFailed || st.sweepTruncated || ingestion.stats.eventsFailed) problems.push('run:disputes_failed');
  if (ls.sweepFailed) problems.push('run:liability_sweep_failed');
  if (!isBalanced([...(getDb().tables.get('financial_ledger')?.values() ?? [])].map(r => r.data))) problems.push('run:ledger_not_balanced');
  const evidence = new Map((await new EvidenceStore({ getDb }).listByRun(plan.runId)).map(e => [e.disputeId, e]));
  const rows = [];
  for (const d of disputes.filter(x => opened.has(x.disputeRef))) {
    const at = (code) => problems.push(`${d.disputeRef}:${code}`);
    const disputeId = opened.get(d.disputeRef);
    const row = await service.get(disputeId); const ev = evidence.get(disputeId);
    const [intake, end] = [atIntake.get(d.disputeRef), await caseOf(disputeId)];
    if (!TERMINAL.includes(row?.state) || row.followUpsDone !== true || row.outcome?.decidedBy !== 'simulated_issuer') { at('dispute_unfinished'); continue; }
    if (row.attention || ev?.agentEvidence !== 'read') { at('dispute_needs_attention'); continue; }
    if (!intake || !end) { at('proposal_missing'); continue; }
    const cited = new Set(citedFactIds(ev.packet));
    const isAgents = new Set(ev.facts.filter(isAgentFact).map(f => f.id));
    const [baseCites, agentCites] = [[...cited].filter(id => !isAgents.has(id)), [...cited].filter(id => isAgents.has(id))];
    const paired = Object.fromEntries(RECOGNITION_LEVELS.map((recognition) => {
      const r = pairedDecision({ disputeId, facts: ev.facts, category: row.reasonCategory, baseCites, agentCites, weights: EVIDENCE_WEIGHTS, recognition, rollOf: decisionRoll, winProbabilityOf: winProbability });
      return [recognition, { without: r.without, with: r.with }];
    }));
    // The real simulated issuer saw the packet with the agent facts. It gives them no weight, so it must have decided like the arm without.
    if ((row.state === 'won') !== paired[0].without.won) { at('issuer_differs_from_base_arm'); continue; }
    rows.push({ seed: plan.seed, ...plan.truth[d.disputeRef], verdict: agentEvidenceVerdict(ev.facts), intake, end, paired });
  }
  return { rows, events, problems };
}

/** -> { seed, rows: [{ seed, cause, variant, verdict, intake, end, paired }], ms }. `verdict`: of the evidence as submitted. Refuses a seed that is
 *  not for `purpose` before anything is planned. It asks for no --confirm-held-out: a caller that says 'held_out' plays those seeds. That
 *  they are played once is evaluation.js's to see to; nothing else may call this with that purpose. `planOf`, `replay` and `inspect` (gets what was stored and sent) are for tests. */
export async function runEpisode({ seed, purpose, minutes = EPISODE_MINUTES, planOf = planK4Run, replay = replayKyaPlan, inspect = () => {} }) {
  assertK4Seed(seed, purpose);
  const startedAt = performance.now();
  const anchorMs = Date.parse(KYA_EVAL_ANCHOR);
  const log = () => {};   // failures are counted by the services and make the episode incomplete
  const plan = planOf({ runId: simRunIdFor(seed, anchorMs), seed, purpose, minutes });
  let stage = 'episode_failed';
  let r;
  try {
    r = await replay(plan, {
      anchorMs, k2: true, payments: true, intelligence: false,
      extend: async ({ getDb, services, clock, setClock, origin, principals, toTime }) => {
        const { liability, status } = await startLiability({ getDb, services, disputeReader: createAgentDisputeReader({ getDb }), clock, log });
        if (!status.enabled) throw incomplete(['liability_off']);
        await liability.service.noteEarlierRuns();   // before the first request, as a gateway that was started before the run
        return {
          clockOf: (base) => clockWithEvents(base, credentialEventsOf(plan, { principals, toTime })),
          after: async ({ outcomes, handoffs }) => {
            const { disputes, problems } = resolveDisputes(plan, { outcomes, handoffs });
            const unusable = outcomes.map(o => outcomeProblem(o)).filter(Boolean);
            if (problems.length || unusable.length) throw incomplete([...reasonsOf(problems), ...unusable]);
            stage = 'disputes_failed';
            const played = await playDisputes({ plan, disputes, getDb, clock, setClock, origin, startMs: anchorMs + REAL_DAY_MS, liability, log });
            inspect({ tables: [...getDb().tables].map(([t, rows]) => [t, [...rows.values()].map(x => x.data)]), events: played.events });
            return played;
          }
        };
      }
    });
  } catch (err) { throw err.code === 'episode_incomplete' ? err : incomplete([stage, safeErrorCode(err)]); }
  const { rows, problems } = r.extended;
  const found = [...reasonsOf(problems), ...r.payProblems.map(p => `payments_${p}`), ...(r.analyst.failed ? ['analyst_review_failed'] : []), ...(rows.length === plan.disputes.length ? [] : ['disputes_missing'])];
  if (found.length) throw incomplete(found);
  return { seed, rows, ms: Math.round(performance.now() - startedAt) };
}
