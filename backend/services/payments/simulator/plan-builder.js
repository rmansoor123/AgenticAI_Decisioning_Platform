// backend/services/payments/simulator/plan-builder.js — collects checkouts (each with its issuer result) in generation
// order, then sorts by ts and assigns ids in ts order, so a checkout's number says when it happened, never who made it.
import { CHECKOUT_TOPIC, ISSUER_TOPIC, ACCOUNT_FIELD } from '../constants.js';
import { CURRENCY } from '../../../agents/core/payment-risk/vocabulary.js';
import { runTag, seq6 } from './ids.js';
import { iso } from './catalog.js';

export class PlanBuilder {
  constructor({ runId }) {
    this.runId = runId;
    this.tag = runTag(runId);
    this.items = [];
    this.labels = [];
    this.gen = 0;
  }

  /** c = { tsMs, buyer: { buyerId, country, createdMs }, merchantId, card: { fingerprint, bin, last4, info }, token, device,
   *  net: { ip, type, country }, billing: { hash, country }, shipping: { hash, country }, amount, resaleClass, itemCount,
   *  channel, issuer: { decision, responseCode, threeDS, liabilityShift }, issuerDelayMs }. Returns a ref for labels. */
  checkout(c) {
    const ref = { ...c, gen: this.gen++, checkoutId: null };
    this.items.push(ref);
    return ref;
  }

  label(pattern, refs) { if (refs.length) this.labels.push({ pattern, refs: [...refs] }); }

  finalize() {
    const ordered = [...this.items].sort((a, b) => a.tsMs - b.tsMs || a.gen - b.gen);
    const events = [];
    ordered.forEach((it, i) => {
      const seq = seq6(i + 1);
      it.checkoutId = `CHK-${this.tag}-${seq}`;
      const common = { schemaVersion: 1, checkoutId: it.checkoutId, runId: this.runId, simulated: true, [ACCOUNT_FIELD]: it.buyer.buyerId };
      events.push({ topic: CHECKOUT_TOPIC, key: it.buyer.buyerId, tsMs: it.tsMs, order: 0, gen: it.gen, value: {
        ...common, eventId: `PCE-${this.tag}-${seq}`, ts: iso(it.tsMs), account: { createdAt: iso(it.buyer.createdMs), country: it.buyer.country },
        merchantId: it.merchantId, card: { token: it.token, fingerprint: it.card.fingerprint, bin: it.card.bin, last4: it.card.last4 },
        device: { fingerprint: it.device }, ip: it.net.ip, network: { ipCountry: it.net.country ?? null, networkType: it.net.type ?? null },
        billing: { hash: it.billing.hash, country: it.billing.country }, shipping: { hash: it.shipping.hash, country: it.shipping.country },
        amount: { value: it.amount, currency: CURRENCY }, items: { count: it.itemCount, resaleClass: it.resaleClass }, channel: it.channel
      } });
      const its = it.tsMs + it.issuerDelayMs;
      events.push({ topic: ISSUER_TOPIC, key: it.buyer.buyerId, tsMs: its, order: 1, gen: it.gen, value: {
        ...common, eventId: `PIE-${this.tag}-${seq}`, ts: iso(its), decision: it.issuer.decision, responseCode: it.issuer.responseCode,
        threeDS: { outcome: it.issuer.threeDS }, liabilityShift: it.issuer.liabilityShift
      } });
    });
    events.sort((a, b) => a.tsMs - b.tsMs || a.order - b.order || a.gen - b.gen);
    const labels = this.labels.map((l, i) => ({ labelId: `PGT-${this.tag}-${String(i + 1).padStart(4, '0')}`, runId: this.runId, pattern: l.pattern, checkoutIds: l.refs.map(r => r.checkoutId), simulated: true }));
    // P3: the finalized checkouts (ids assigned) for the dispute planner; mechanism fields only, never a label.
    const checkouts = ordered.map(it => ({ checkoutId: it.checkoutId, tsMs: it.tsMs, amount: it.amount, brand: it.card.info?.brand ?? null, issuer: { decision: it.issuer.decision, liabilityShift: it.issuer.liabilityShift === true } }));
    return { events: events.map(({ topic, key, value }) => ({ topic, key, value })), labels, checkouts };
  }
}
