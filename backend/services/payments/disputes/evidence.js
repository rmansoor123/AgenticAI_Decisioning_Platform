// backend/services/payments/disputes/evidence.js
/**
 * Deterministic representment evidence (spec §7 "from stored data only"; plan P3 R3, ruling 5). For every dispute,
 * independent of and before any LLM: the facts (stored values of the disputed checkout, counts over the same account's
 * earlier approved checkouts in HISTORY_DAYS (at most HISTORY_CAP rows), posted refunds), the reason-category manual
 * packet (it always passes the check) and its strength. Facts carry no identifier, hash, BIN, last 4 or address: counts,
 * outcomes, countries compared, amounts and a date; an unavailable fact carries no value it never observed (null; delivery
 * proof for physical goods is the named value 'unavailable'). Assembly is idempotent per dispute (one evidence row).
 */
import { FACT_KINDS, FACT_FIELDS, manualPacket, checkPacket, evidenceStrength, citedFactIds } from '../../../agents/core/payment-risk/representment.js';
import { accountAgeDays } from '../../../agents/core/payment-risk/features.js';
import { usdOf } from '../../../agents/core/payment-risk/actions.js';
import { CheckoutStore } from '../stores.js';
import { DisputeStore, EvidenceStore, LossStore } from './stores.js';
import { evidenceIdFor } from './ids.js';
import { EVIDENCE_WEIGHTS, EVIDENCE_WEIGHTS_VERSION, EVIDENCE_PHRASES } from './evidence-config.js';

export const EVIDENCE_VERSION = 'pay-dispute-evidence-v1';
export const HISTORY_DAYS = 180;
export const HISTORY_CAP = 200;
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

export class EvidenceBuilder {
  constructor({ getDb, weights = EVIDENCE_WEIGHTS, phrases = EVIDENCE_PHRASES, clock = Date.now }) {
    Object.assign(this, { getDb, weights, phrases, clock });
    this.checkouts = new CheckoutStore({ getDb });
    this.disputes = new DisputeStore({ getDb });
    this.evidenceStore = new EvidenceStore({ getDb });
    this.losses = new LossStore({ getDb });
  }

  async gather({ dispute }) {
    const checkout = await this.checkouts.get(dispute.checkoutId);
    if (!checkout?.ts) throw Object.assign(new Error('checkout_missing'), { code: 'checkout_missing' });
    const since = new Date(Date.parse(checkout.ts) - HISTORY_DAYS * DAY).toISOString();
    const { rows: prior } = await this.checkouts.listPrior({ field: 'buyerId', key: checkout.buyerId, sinceIso: since, untilIso: checkout.ts, cap: HISTORY_CAP });
    const approvedIds = prior.filter(r => r.issuer?.decision === 'approved').map(r => r.checkoutId);
    const disputedIds = new Set((await this.disputes.listByCheckouts(approvedIds)).map(d => d.checkoutId));
    const refundedCents = (await this.losses.listByCheckout(checkout.checkoutId)).filter(l => l.source === 'refund' && l.posting?.status === 'posted').reduce((s, l) => s + (l.amountCents || 0), 0);
    return buildFacts({ checkout, prior, disputedIds, refundedCents });
  }

  async assemble({ dispute }) {
    const evidenceId = evidenceIdFor(dispute.disputeId);
    const existing = await this.evidenceStore.get(evidenceId);
    if (existing) return existing;
    const facts = await this.gather({ dispute });
    const packet = manualPacket(facts, dispute.reasonCategory, { phrases: this.phrases });
    if (!checkPacket(packet, facts, { phrases: this.phrases }).ok) throw Object.assign(new Error('manual_packet_invalid'), { code: 'manual_packet_invalid' });
    const now = new Date(this.clock()).toISOString();
    const row = {
      evidenceId, disputeId: dispute.disputeId, runId: dispute.runId ?? null, simulated: dispute.simulated === true, version: EVIDENCE_VERSION, weightsVersion: EVIDENCE_WEIGHTS_VERSION,
      category: dispute.reasonCategory, facts, manualPacket: packet,
      manualStrength: evidenceStrength({ facts, citedIds: citedFactIds(packet), category: dispute.reasonCategory, weights: this.weights }),
      packet: { version: 1, source: 'manual', sections: packet.sections, approvedBy: null, approvedAt: null, editedBy: null, updatedAt: now },
      draft: { status: 'not_requested', reason: null, codes: [], output: null, attemptId: null, version: null, costUsd: null, at: null },
      reviews: [], createdAt: now
    };
    await this.evidenceStore.put(row);
    return row;
  }
}
