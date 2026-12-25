// backend/services/payments/__tests__/helpers/representment-golden.js — the disputes of one Payments plan through the real
// ingestion, evidence builder and dispute service on the memory db (plan K4 step 3.1). fixtures/representment-golden.json was
// written with the code BEFORE agent facts existed (commit "test(payments): golden file of representment ..."). Do not
// regenerate it to make a test pass: a difference means that a dispute without an agent is argued, checked or shown differently.
import { createHash } from 'crypto';
import { replayPaymentsPlan } from '../../../../evaluation/payments/replay.js';
import { createMemoryLedger } from '../../../../evaluation/payments/memory-ledger.js';
import { createKeyedHasher } from '../../../../agents/core/payment-risk/hashing.js';
import { normalizeDisputeEvent } from '../../../../agents/core/payment-risk/dispute-event.js';
import { REASON_CATEGORIES } from '../../../../agents/core/payment-risk/disputes.js';
import { checkPacket } from '../../../../agents/core/payment-risk/representment.js';
import { planRun } from '../../simulator/plan.js';
import { createSimulatedIssuerDecider } from '../../simulator/issuer-decision.js';
import { PAYMENTS_WEIGHTS } from '../../scoring.js';
import { isKnownReason } from '../../disputes/reasons.js';
import { PaymentsLedger } from '../../disputes/ledger-adapter.js';
import { LossService } from '../../disputes/losses.js';
import { EvidenceBuilder } from '../../disputes/evidence.js';
import { EVIDENCE_PHRASES } from '../../disputes/evidence-config.js';
import { buildDraftPrompt } from '../../disputes/drafter-prompt.js';
import { DisputeService } from '../../disputes/dispute-service.js';
import { disputeDetailView } from '../../disputes/views.js';
import { evidenceIdFor } from '../../disputes/ids.js';
import { TEST_KEY } from './events.js';

const SEED = 1101;
const ANCHOR = Date.parse('2026-12-10T12:00:00.000Z');
const DAY_MS = 60000;
const ANALYST = { reviewerId: 'ana' };
const sha = (x) => createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex');
const iso = (ms) => new Date(ms).toISOString();

/** Claims about an agent, a mandate or a signature on a dispute that has no agent facts: judged as before those facts existed. */
export const PROBES = Object.freeze([
  'The purchase was within the mandate.', 'The mandate was signed.', 'The agent key was in good standing.', 'A software agent placed the order.', 'Signed requests are logged.',
  'A signature is on file.', 'The carrier has a delivery signature.', 'The account holder authorised the order.', 'The parcel was delivered.', 'Order amount: $49.99.'
]);

export async function representmentGolden() {
  const plan = planRun({
    runId: `PSIM-${SEED}_20261210T1200`, seed: SEED, hasher: createKeyedHasher(TEST_KEY), merchants: Array.from({ length: 8 }, (_, i) => `SLR-DSP-${i + 1}`),
    buyers: 60, anchorMs: ANCHOR, minutes: 60, historyDays: 7
  });
  const clock = { t: ANCHOR };
  const now = () => clock.t;
  const log = () => {};
  const { getDb } = await replayPaymentsPlan({ plan, secret: TEST_KEY, weights: PAYMENTS_WEIGHTS, clock: now });
  const ledger = new PaymentsLedger({ getDb, ledger: createMemoryLedger(getDb), clock: now });
  const losses = new LossService({ getDb, ledger, riskEvents: null, clock: now, log });
  const evidence = new EvidenceBuilder({ getDb, clock: now });
  const service = new DisputeService({ getDb, ledger, losses, evidence, decider: createSimulatedIssuerDecider(), clock: now, log });

  const systems = new Set();
  const disputes = [];
  for (const [i, d] of plan.disputes.entries()) {
    clock.t = ANCHOR + 86400000 + i * 1000;
    const { event } = normalizeDisputeEvent({ schemaVersion: 1, eventId: d.eventId, disputeRef: d.disputeRef, checkoutId: d.checkoutId, runId: plan.runId, simulated: true, network: d.network, reasonCode: d.reasonCode, amount: { value: d.amount, currency: 'USD' }, openedAt: iso(clock.t), dueAt: iso(clock.t + d.responseDays * DAY_MS), dayMs: DAY_MS }, { isKnownReason });
    const { disputeId } = await service.intake(event);
    const assembled = await evidence.evidenceStore.get(evidenceIdFor(disputeId));
    const { facts } = assembled;
    const categories = {};
    for (const reasonCategory of REASON_CATEGORIES) {
      const row = await new EvidenceBuilder({ getDb: scratch(getDb), clock: now }).assemble({ dispute: { disputeId, checkoutId: d.checkoutId, reasonCategory } });
      const { system, user } = buildDraftPrompt({ category: reasonCategory, facts });
      systems.add(system);
      categories[reasonCategory] = { packet: row.manualPacket, strength: row.manualStrength, user: sha(user) };
    }
    const probes = PROBES.map(text => checkPacket({ sections: [{ heading: 'Order', claims: [{ text, cites: ['F12'] }] }] }, facts, { phrases: EVIDENCE_PHRASES }).codes);
    await service.approvePacket({ disputeId, packetVersion: 1, reviewer: ANALYST });
    await service.submit({ disputeId, packetVersion: 1, reviewer: ANALYST });
    disputes.push({ disputeId, facts, categories, probes, assembled: sha(assembled) });
  }
  clock.t += 120 * DAY_MS;
  await service.sweep();
  for (const x of disputes) {
    const [row, ev] = [await service.get(x.disputeId), await service.evidenceStore.get(evidenceIdFor(x.disputeId))];
    Object.assign(x, { state: row.state, row: sha(row), view: sha(disputeDetailView(row, ev, { nowMs: clock.t, escalateDays: 3 })) });
  }
  const [first] = disputes;
  return { seed: SEED, system: [...systems], user: buildDraftPrompt({ category: 'fraud', facts: first.facts }).user, disputes };
}

/** The same tables without the evidence rows, so a dispute can be assembled again under another reason category. */
function scratch(getDb) {
  const db = getDb();
  const hide = { getById: async (table, ...rest) => (table === 'pay_dispute_evidence' ? null : db.getById(table, ...rest)), insert: async () => {} };
  return () => new Proxy(db, { get: (target, k) => hide[k] ?? (typeof target[k] === 'function' ? target[k].bind(target) : target[k]) });
}
