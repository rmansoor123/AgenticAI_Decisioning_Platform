// backend/services/payments/disputes/evidence.js
/**
 * Deterministic representment evidence (spec §7 "from stored data only"; plan P3 R3, ruling 5). For every dispute,
 * independent of and before any LLM: the facts (stored values of the disputed checkout, counts over the same account's
 * earlier approved checkouts in HISTORY_DAYS (at most HISTORY_CAP rows), posted refunds), the reason-category manual
 * packet (it always passes the check) and its strength. Facts carry no identifier, hash, BIN, last 4 or address: counts,
 * outcomes, countries compared, amounts and a date; an unavailable fact carries no value it never observed (null; delivery
 * proof for physical goods is the named value 'unavailable'). Assembly is idempotent per dispute (one evidence row).
 * Agent purchases (plan K4 Task 3): a checkout with an agentRequestRef always gets eight more facts, from the injected
 * `agentEvidence` port ({ requestRef, checkoutId, purchase } -> one value per AGENT_FACT_KINDS). This module does not know who
 * answers. No port, no usable answer (one in which nothing is known included) or no answer in time is never "there is no agent evidence": the facts are then unavailable.
 */
import { FACT_KINDS, FACT_FIELDS, AGENT_FACT_KINDS, AGENT_FACT_FIELDS, AGENT_VALUE_PHRASE_KINDS, manualPacket, checkPacket, evidenceStrength, citedFactIds, keepKnownAdverse } from '../../../agents/core/payment-risk/representment.js';
import { accountAgeDays } from '../../../agents/core/payment-risk/features.js';
import { usdOf, centsOf } from '../../../agents/core/payment-risk/actions.js';
import { CheckoutStore } from '../stores.js';
import { DisputeStore, EvidenceStore, LossStore } from './stores.js';
import { evidenceIdFor } from './ids.js';
import { EVIDENCE_WEIGHTS, EVIDENCE_WEIGHTS_VERSION, phrasesFor } from './evidence-config.js';

export const EVIDENCE_VERSION = 'pay-dispute-evidence-v1';
export const HISTORY_DAYS = 180;
export const HISTORY_CAP = 200;
/** The port is asked while the dispute is locked, so it may not take long. After two timeouts in a
 *  row the port counts as silent and first attempts wait for a moment (less than one sweep interval): many waiting disputes cost
 *  one timeout per sweep, not one each. One slow purchase can still delay the others, by 15 to 60 s as measured, but costs them no
 *  evidence: a dispute that waited has not tried (AGENT_EVIDENCE_PAUSED). Before a dispute gives
 *  up, and for an analyst, the port is asked whether it is silent or not. */
export const AGENT_EVIDENCE_TIMEOUT_MS = 1000;
export const AGENT_EVIDENCE_PAUSE_MS = 10000;
export const AGENT_EVIDENCE_PAUSED = 'agent_evidence_paused';
const SILENT_AFTER = 2;
const failure = (code) => Object.assign(new Error(code), { code });
/** The only codes that a failure of the port leaves in rows and logs: its own error could carry anything. */
const PORT_ERROR_CODES = Object.freeze(['kya_unavailable']);
const DAY = 86400000;

export function buildFacts({ checkout, prior, disputedIds, refundedCents }) {
  const issuer = checkout.issuer ?? null;
  const approved = prior.filter(r => r?.issuer?.decision === 'approved' && r.checkoutId !== checkout.checkoutId);
  const age = accountAgeDays(checkout.accountCreatedAt, checkout.ts);
  const values = {
    three_ds: { value: typeof issuer?.threeDS === 'string' ? issuer.threeDS : null, available: typeof issuer?.threeDS === 'string' },
    liability_shift: issuer ? { value: issuer.liabilityShift === true, available: true } : { value: null, available: false },
    cvv_result: issuer?.decision === 'approved' && issuer?.responseCode === '00' ? { value: 'match', available: true } : { value: null, available: false },
    avs_country: typeof checkout.billingCountry === 'string' && typeof checkout.cardCountry === 'string'
      ? { value: checkout.billingCountry === checkout.cardCountry ? 'match' : 'mismatch', available: true } : { value: null, available: false },
    device_continuity: { value: approved.filter(r => r.deviceKey && r.deviceKey === checkout.deviceKey).length, available: true },
    shipping_continuity: { value: approved.filter(r => r.shippingHash && r.shippingHash === checkout.shippingHash).length, available: true },
    prior_undisputed: { value: approved.filter(r => !disputedIds.has(r.checkoutId)).length, available: true },
    account_age: { value: age, available: Number.isFinite(age) },
    delivery: checkout.resaleClass === 'digital' ? { value: 'digital_goods', available: true } : { value: 'unavailable', available: false },
    item_class: { value: checkout.resaleClass ?? null, available: typeof checkout.resaleClass === 'string' },
    refund_processed: { value: usdOf(refundedCents) ?? 0, available: true },
    amount: { value: checkout.amount, available: true },
    order_date: { value: String(checkout.ts).slice(0, 10), available: true }
  };
  return FACT_KINDS.map((kind, i) => ({ id: `F${i + 1}`, kind, field: FACT_FIELDS[kind], value: values[kind].value, available: values[kind].available }));
}

/** What was charged, as Payments stored it. `accountId` is only for the comparison with the mandate (ruling U23): it is in no fact,
 *  row, view, prompt or log. */
export const purchaseOf = (checkout) => ({ amountCents: centsOf(checkout.amount), currency: checkout.currency ?? null, counterparty: checkout.merchantId ?? null, accountId: checkout.buyerId ?? null });

const AGENT_VALUE_OK = Object.freeze({
  mandate_cap: (v) => Number.isFinite(v) && v > 0, mandate_expiry: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v), agent_requests: (v) => Number.isInteger(v) && v >= 0
});
const agentValueOk = (kind, v) => (Object.hasOwn(AGENT_VALUE_OK, kind) ? AGENT_VALUE_OK[kind](v) : AGENT_VALUE_PHRASE_KINDS[kind].includes(v));
/** F14-F21. `agent` holds one value per AGENT_FACT_KINDS; null, or a value outside the kind's vocabulary, is unavailable (so no
 *  identifier can pass through to a packet or a prompt). `agent` null: not an agent purchase, no facts. */
export const buildAgentFacts = (agent) => (agent ? AGENT_FACT_KINDS.map((kind, i) => {
  const available = agentValueOk(kind, agent[kind]);
  return { id: `F${FACT_KINDS.length + 1 + i}`, kind, field: AGENT_FACT_FIELDS[kind], value: available ? agent[kind] : null, available };
}) : []);

const manualVersion = ({ evidence, assembledAt }, version) => ({ version, source: 'manual', sections: evidence.manualPacket.sections, approvedBy: null, approvedAt: null, editedBy: null, updatedAt: assembledAt });
const usableAnswer = (a) => Boolean(a) && typeof a === 'object' && !Array.isArray(a) && AGENT_FACT_KINDS.some(k => Object.hasOwn(a, k));

export class EvidenceBuilder {
  /** phrases: only to replace the committed table; by default each dispute's facts choose theirs (phrasesFor). */
  constructor({ getDb, weights = EVIDENCE_WEIGHTS, phrases = null, agentEvidence = null, agentEvidenceTimeoutMs = AGENT_EVIDENCE_TIMEOUT_MS, clock = Date.now }) {
    Object.assign(this, { getDb, weights, phrases, agentEvidence, agentEvidenceTimeoutMs, clock });
    Object.assign(this, { agentPortTimeouts: 0, agentPortSilentAt: null });
    this.checkouts = new CheckoutStore({ getDb });
    this.disputes = new DisputeStore({ getDb });
    this.evidenceStore = new EvidenceStore({ getDb });
    this.losses = new LossStore({ getDb });
  }

  /** The agent facts as they are now. Throws when the port is missing or fails: that is no evidence of anything. A checkout that cannot
   *  be read is Payments' own failure, with its own code: the port was not asked at all. */
  async agentFactsNow({ dispute }) {
    let checkout;
    try { checkout = await this.checkouts.get(dispute.checkoutId); } catch (cause) { throw Object.assign(failure('checkout_unavailable'), { cause }); }
    if (!checkout) throw failure('checkout_missing');
    return this._askAgentPort(checkout);
  }

  _agentPortPaused() {
    const silentFor = this.agentPortTimeouts >= SILENT_AFTER ? this.clock() - this.agentPortSilentAt : Infinity;
    return silentFor >= 0 && silentFor < AGENT_EVIDENCE_PAUSE_MS;
  }

  /** A late answer is ignored. */
  async _askAgentPort(checkout) {
    if (typeof this.agentEvidence !== 'function') throw failure('agent_evidence_off');
    const input = { requestRef: checkout.agentRequestRef, checkoutId: checkout.checkoutId, purchase: purchaseOf(checkout) };
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ late: true }), this.agentEvidenceTimeoutMs); timer.unref?.(); });
    const asked = Promise.resolve().then(() => this.agentEvidence(input)).then((answer) => ({ answer }), (err) => ({ code: PORT_ERROR_CODES.includes(err?.code) ? err.code : 'agent_evidence_failed' }));
    const { late: silent, code, answer } = await Promise.race([asked, late]);
    clearTimeout(timer);
    if (silent) {
      Object.assign(this, { agentPortTimeouts: this.agentPortTimeouts + 1, agentPortSilentAt: this.clock() });
      throw failure('agent_evidence_timeout');
    }
    this.agentPortTimeouts = 0;   // an error is not silence
    if (code) throw failure(code);
    if (!usableAnswer(answer)) throw failure('agent_evidence_invalid');
    const facts = buildAgentFacts(answer);
    if (!facts.some(f => f.available)) throw failure('agent_evidence_empty');
    return facts;
  }

  /** One evidence row is written per dispute, so an outage of the port must neither freeze a packet without the agent facts nor
   *  cost the deadline: the failure is thrown (the dispute service tries again) until its last attempt (ruling U4), or until a
   *  repeated failure after a quarter of the response window (ruling 19). Then the facts are stated as unavailable; at once when no
   *  port is wired, which no retry can change. */
  _giveUpOnAgentPort(dispute, lastAttempt) {
    return lastAttempt || typeof this.agentEvidence !== 'function' || (dispute.assembleAttempts > 1 && this._pastQuarter(dispute));
  }
  _pastQuarter(dispute) {
    const [opened, due] = [Date.parse(dispute.openedAt), Date.parse(dispute.dueAt)];
    return this.clock() >= opened + (due - opened) / 4;
  }

  async gather(opts) { return (await this._collect(opts)).facts; }

  /** -> { facts, agentEvidence }: `agentEvidence` is 'read' or 'unavailable' when there are agent facts, else null. */
  async _collect({ dispute, lastAttempt = false, mustAnswer = false }) {
    const checkout = await this.checkouts.get(dispute.checkoutId);
    if (!checkout?.ts) throw Object.assign(new Error('checkout_missing'), { code: 'checkout_missing' });
    const since = new Date(Date.parse(checkout.ts) - HISTORY_DAYS * DAY).toISOString();
    const { rows: prior } = await this.checkouts.listPrior({ field: 'buyerId', key: checkout.buyerId, sinceIso: since, untilIso: checkout.ts, cap: HISTORY_CAP });
    const approvedIds = prior.filter(r => r.issuer?.decision === 'approved').map(r => r.checkoutId);
    const disputedIds = new Set((await this.disputes.listByCheckouts(approvedIds)).map(d => d.checkoutId));
    const refundedCents = (await this.losses.listByCheckout(checkout.checkoutId)).filter(l => l.source === 'refund' && l.posting?.status === 'posted').reduce((s, l) => s + (l.amountCents || 0), 0);
    const facts = buildFacts({ checkout, prior, disputedIds, refundedCents });
    if (!checkout.agentRequestRef) return { facts, agentEvidence: null };
    if (typeof this.agentEvidence === 'function' && !mustAnswer && !lastAttempt && !this._pastQuarter(dispute) && this._agentPortPaused()) throw failure(AGENT_EVIDENCE_PAUSED);
    try {
      return { facts: [...facts, ...await this._askAgentPort(checkout)], agentEvidence: 'read' };
    } catch (err) {
      if (mustAnswer || !this._giveUpOnAgentPort(dispute, lastAttempt)) throw err;
      return { facts: [...facts, ...buildAgentFacts({})], agentEvidence: 'unavailable' };
    }
  }

  /** lastAttempt: the caller will not try again. */
  async assemble({ dispute, lastAttempt = false }) {
    const evidenceId = evidenceIdFor(dispute.disputeId);
    const existing = await this.evidenceStore.get(evidenceId);
    if (existing) return existing;
    const content = this._content(dispute, await this._collect({ dispute, lastAttempt }));
    const now = content.assembledAt;
    const row = {
      evidenceId, disputeId: dispute.disputeId, runId: dispute.runId ?? null, simulated: dispute.simulated === true, version: EVIDENCE_VERSION, weightsVersion: EVIDENCE_WEIGHTS_VERSION,
      category: dispute.reasonCategory, ...content.evidence,
      packet: manualVersion(content, 1),
      draft: { status: 'not_requested', reason: null, codes: [], output: null, attemptId: null, version: null, costUsd: null, at: null },
      reviews: [], createdAt: now, ...content.agent
    };
    await this.evidenceStore.put(row);
    return row;
  }

  /** The evidence row of an agent dispute with the facts as they are now and a new, unapproved manual packet (ruling U22). Not
   *  stored here. The port must answer, and what it does not know replaces no known adverse fact, whether that one was stored at
   *  assembly or seen by a refused submit (`adverseSeen`, ruling U27). */
  async reassembled({ dispute, evidence }) {
    const { facts, agentEvidence } = await this._collect({ dispute, mustAnswer: true });
    const { adverseSeen = [], ...row } = evidence;
    const kept = keepKnownAdverse([...adverseSeen, ...(evidence.facts || [])], facts, new Date(this.clock()).toISOString());
    const content = this._content(dispute, { facts: kept, agentEvidence });
    return { ...row, ...content.evidence, packet: manualVersion(content, evidence.packet.version + 1), ...content.agent };
  }

  _content(dispute, { facts, agentEvidence }) {
    const phrases = this.phrases ?? phrasesFor(facts);
    const packet = manualPacket(facts, dispute.reasonCategory, { phrases });
    if (!checkPacket(packet, facts, { phrases }).ok) throw Object.assign(new Error('manual_packet_invalid'), { code: 'manual_packet_invalid' });
    const assembledAt = new Date(this.clock()).toISOString();
    return {
      assembledAt, agent: agentEvidence ? { agentEvidence, assembledAt } : {},
      evidence: { facts, manualPacket: packet, manualStrength: evidenceStrength({ facts, citedIds: citedFactIds(packet), category: dispute.reasonCategory, weights: this.weights }) }
    };
  }
}
