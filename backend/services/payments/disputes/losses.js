// backend/services/payments/disputes/losses.js
/**
 * Payments losses (spec §7 "Losses"; plan P3 R2, rulings 8, 9, 11, 14, 15). One pay_losses row per lost or accepted
 * chargeback, analyst write-off or analyst refund (the ATO funds_lost mirror is ato-loss-reader.js). A chargeback loss row
 * references the dispute's terminal posting (posted by the dispute service). Write-offs and refunds are posted here and are
 * analyst-only: a token-resolved reviewer ({ reviewerId }; the route never takes a reviewer from the body), a reason from
 * ANALYST_LOSS_REASONS, a checkout without an open dispute, and integer cents within the checkout's remaining capacity
 * (losses of every payments source on one checkout never exceed its amount). Idempotent: one write-off and one refund per
 * checkout (deterministic ids); the same amount again answers `exists`, another amount `loss_exists_conflict`. Write-ahead:
 * the loss row is stored with a pending posting before the ledger write and settled after it, so a crash in between resumes
 * (the adapter adopts a pair already written). A refused posting (key_conflict included: a foreign pair under the key) is
 * final: the row is flagged `attention: posting_refused:<code>` and never retried. A dispute counts as open while it is
 * non-terminal or its follow-ups (terminal posting, loss row) are not done (amendment A2). Attribution is observable
 * only (category, band and top factor at scoring, liability carrier), never ground truth. Every loss writes one LOSS_POSTED risk event; analyst losses are audited with the
 * reviewer as actor (codes, amounts, payments ids). Per-checkout in-process lock (single gateway): every ledger posting of
 * this service is made inside it (amendment A12).
 */
import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';
import { centsOf, usdOf, liabilityOf } from '../../../agents/core/payment-risk/actions.js';
import { isTerminal } from '../../../agents/core/payment-risk/disputes.js';
import { errorCode, DISPUTE_RISK_EVENT_TYPES } from '../constants.js';
import { CheckoutStore, ScoreStore } from '../stores.js';
import { DisputeStore, LossStore } from './stores.js';
import { lossIdFor, postingKeyFor, reviewerIdOf, createKeyedLock } from './ids.js';
import { PostingRefused } from './ledger-adapter.js';

export const LOSS_SOURCES = Object.freeze(['chargeback_lost', 'chargeback_accepted', 'write_off', 'refund', 'ato_funds_lost']);
export const PAYMENT_LOSS_SOURCES = Object.freeze(LOSS_SOURCES.filter(s => s !== 'ato_funds_lost'));
export const LOSS_BASES = Object.freeze(['simulated_issuer', 'deadline_missed', 'analyst', 'ato_recovery']);
export const ANALYST_LOSS_REASONS = Object.freeze(['confirmed_fraud', 'unrecoverable', 'goodwill']);
const BASIS_OF_DECISION = Object.freeze({ simulated_issuer: 'simulated_issuer', deadline_missed: 'deadline_missed', analyst_accepted: 'analyst' });
const AUDIT_TYPE = Object.freeze({ write_off: 'payments.loss_written_off', refund: 'payments.loss_refunded' });
const ANALYST_SOURCES = Object.freeze(['write_off', 'refund']);
/** The posting key of an analyst write-off / refund row: the one its write-ahead intent stores (final review M1), else the
 *  key the adapter derives from (kind, checkout) — rows written before the intent carried it. */
export const analystPostingKeyOf = (loss) => (typeof loss?.posting?.postingKey === 'string' ? loss.posting.postingKey : postingKeyFor(loss.source, loss.checkoutId));

export class LossError extends Error {
  constructor(code, status = 409) { super(code); this.name = 'LossError'; this.code = code; this.status = status; }
}

export function attributionOf({ checkout, score, dispute = null }) {
  return {
    reasonCategory: dispute?.reasonCategory ?? null,
    band: score?.band ?? null,
    topFactor: Array.isArray(score?.factors) && typeof score.factors[0]?.feature === 'string' ? score.factors[0].feature : null,
    carrier: checkout ? liabilityOf(checkout.issuer).carrier : null
  };
}

export class LossService {
  constructor({ getDb, ledger, riskEvents = null, getAudit = () => null, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getDb, ledger, riskEvents, getAudit, clock, log });
    this.checkouts = new CheckoutStore({ getDb });
    this.scores = new ScoreStore({ getDb });
    this.disputes = new DisputeStore({ getDb });
    this.losses = new LossStore({ getDb });
    this.withLock = createKeyedLock();
    this.stats = { recorded: 0, exists: 0, refused: 0, failed: 0, riskEvents: 0, riskEventsCapped: 0, lastFailureCode: null };
  }

  _now() { return new Date(this.clock()).toISOString(); }
  _fail(err) { this.stats.failed++; this.stats.lastFailureCode = errorCode(err); }

  /** The shared per-checkout lock (amendment A16): every capacity check and every loss posting of a checkout (analyst
   *  write-offs and refunds here, chargeback loss postings through postChargebackLoss) runs inside it. Not re-entrant. */
  withCheckoutLock(checkoutId, fn) { return this.withLock(`checkout:${checkoutId}`, fn); }

  /** Remaining loss capacity of a checkout in cents: its amount minus
   *  (a) every payments loss row on it that is not refused (a pending analyst row counts only with ledger rows under its
   *      key: a crash after the ledger write; final review M6), and
   *  (b) every lost / accepted dispute posting on it that already consumed money but has no loss row yet (fix round 1, I1):
   *      posted or imbalanced, or pending with ledger rows under its key (a crash after the ledger write). A pending intent
   *      with no ledger rows holds nothing: its check and its write happen together under withCheckoutLock.
   *  exceptLossId leaves one loss row out (resuming that row's own posting); exceptDisputeId leaves one dispute (its
   *  postings and its loss rows) out (that dispute's own posting). */
  async capacityCents({ checkout, exceptLossId = null, exceptDisputeId = null }) {
    const total = centsOf(checkout?.amount);
    if (total === null) return 0;
    const rows = [];
    for (const l of await this.losses.listByCheckout(checkout.checkoutId)) {
      if (!PAYMENT_LOSS_SOURCES.includes(l.source) || l.lossId === exceptLossId || l.posting?.status === 'refused' || (exceptDisputeId && l.disputeId === exceptDisputeId)) continue;
      // Final review M6: a pending analyst write-off / refund holds capacity only once its ledger pair landed (the same rule
      // as a pending dispute intent); a write-ahead row whose ledger call failed and was never retried moved no money.
      if (ANALYST_SOURCES.includes(l.source) && l.posting?.status === 'pending' && !(await this.ledger.rowsOf(analystPostingKeyOf(l))).length) continue;
      rows.push(l);
    }
    const counted = new Set(rows.map(l => l.lossId));
    let used = rows.reduce((s, l) => s + (Number.isInteger(l.amountCents) ? l.amountCents : 0), 0);
    for (const d of await this.disputes.listByCheckout(checkout.checkoutId)) {
      if (d.refused || d.disputeId === exceptDisputeId) continue;
      for (const kind of ['lost', 'accepted']) {
        const p = d.postings?.[kind];
        if (!p || p.status === 'refused' || !Number.isInteger(p.amountCents)) continue;
        if (counted.has(lossIdFor(kind === 'accepted' ? 'chargeback_accepted' : 'chargeback_lost', d.disputeId))) continue;
        if (p.status === 'pending' && !(typeof p.postingKey === 'string' && (await this.ledger.rowsOf(p.postingKey)).length)) continue;
        used += p.amountCents;
      }
    }
    return Math.max(0, total - used);
  }

  /** A lost / accepted dispute's loss posting (amendment A16; the dispute service posts every chargeback loss through
   *  here): under the per-checkout lock, refused over_amount (PostingRefused, before any write) when it would push the
   *  checkout's losses above its amount, else PaymentsLedger.post. Returns the ledger result; the caller stores it. */
  async postChargebackLoss({ dispute, kind, amountCents, prior }) {
    if (kind !== 'lost' && kind !== 'accepted') { this.stats.refused++; throw new PostingRefused('not_a_loss_kind'); }
    if (typeof dispute?.checkoutId !== 'string' || typeof dispute.disputeId !== 'string') { this.stats.refused++; throw new PostingRefused('ref_invalid'); }
    return this.withCheckoutLock(dispute.checkoutId, async () => {
      const checkout = await this.checkouts.get(dispute.checkoutId);
      const capacity = await this.capacityCents({ checkout, exceptDisputeId: dispute.disputeId });
      if (Number.isInteger(amountCents) && amountCents > capacity) { this.stats.refused++; throw new PostingRefused('over_amount'); }
      return this.ledger.post({ kind, ref: dispute.disputeId, amountCents, maxCents: capacity, prior: prior ?? dispute.postings ?? {}, simulated: dispute.simulated });
    });
  }

  async _riskEvent(loss) {
    if (!this.riskEvents || !loss.merchantId) return null;
    try {
      const r = await this.riskEvents.write(DISPUTE_RISK_EVENT_TYPES.LOSS_POSTED, { ref: loss.lossId, merchantId: loss.merchantId, at: loss.ts, runId: loss.runId, simulated: loss.simulated, metadata: { lossId: loss.lossId, source: loss.source, basis: loss.basis, amountUsd: loss.amountUsd, reasonCategory: loss.attribution?.reasonCategory ?? null } });
      if (r === 'written') this.stats.riskEvents++;
      else if (r === 'capped') this.stats.riskEventsCapped++;
      return r;
    } catch (err) { this._fail(err); return 'failed'; }
  }

  /** The loss row of a lost or accepted dispute whose terminal posting is posted. Idempotent by loss id. */
  async recordChargebackLoss({ dispute }) {
    const kind = dispute?.state;
    if (kind !== 'lost' && kind !== 'accepted') throw new LossError('not_a_loss_state');
    const posting = dispute.postings?.[kind];
    if (posting?.status !== 'posted') throw new LossError('posting_not_posted');
    if (!Number.isInteger(posting.amountCents) || posting.amountCents < 1) throw new LossError('posting_invalid');
    const source = kind === 'accepted' ? 'chargeback_accepted' : 'chargeback_lost';
    const lossId = lossIdFor(source, dispute.disputeId);
    return this.withCheckoutLock(dispute.checkoutId, async () => {
      const existing = await this.losses.get(lossId);
      if (existing) { this.stats.exists++; return { status: 'exists', loss: existing }; }
      const [checkout, score] = await Promise.all([this.checkouts.get(dispute.checkoutId), this.scores.get(dispute.checkoutId)]);
      const now = this._now();
      let loss = {
        lossId, source, basis: BASIS_OF_DECISION[dispute.outcome?.decidedBy] ?? 'analyst', amountCents: posting.amountCents, amountUsd: usdOf(posting.amountCents), currency: 'USD',
        checkoutId: dispute.checkoutId, disputeId: dispute.disputeId, merchantId: dispute.merchantId ?? checkout?.merchantId ?? null,
        analystReason: dispute.outcome?.analystReason ?? null, reviewerId: dispute.outcome?.reviewerId ?? null,
        attribution: attributionOf({ checkout, score, dispute }), posting, journalEntryIds: [...(posting.entryIds || [])], sourceRef: null, subjectKind: null,
        ts: dispute.outcome?.at ?? now, runId: dispute.runId ?? null, simulated: dispute.simulated === true, recordedAt: now, attention: null
      };
      await this.losses.put(loss);
      this.stats.recorded++;
      loss = { ...loss, riskEvent: await this._riskEvent(loss) };
      await this.losses.update(loss);
      return { status: 'recorded', loss };
    });
  }

  writeOff(input) { return this._analystLoss('write_off', input); }
  refund(input) { return this._analystLoss('refund', input); }

  async _analystLoss(kind, { checkoutId, amountUsd, reasonCode, reviewer } = {}) {
    const reviewerId = reviewerIdOf(reviewer);
    if (!reviewerId) throw new LossError('reviewer_required', 401);
    if (!ANALYST_LOSS_REASONS.includes(reasonCode)) throw new LossError('invalid_reason', 400);
    const cents = typeof amountUsd === 'number' ? centsOf(amountUsd) : null;
    if (cents === null || Math.abs(cents - amountUsd * 100) > 1e-6) throw new LossError('amount_invalid', 422);
    if (typeof checkoutId !== 'string' || !checkoutId) throw new LossError('checkout_not_found', 404);
    const lossId = lossIdFor(kind, checkoutId);
    return this.withCheckoutLock(checkoutId, async () => {
      const checkout = await this.checkouts.get(checkoutId);
      if (!checkout?.ts) throw new LossError('checkout_not_found', 404);
      // A2: open while non-terminal OR its follow-ups are not done (a terminal posting may still be pending); a refused
      // intake never moved money and never blocks.
      if ((await this.disputes.listByCheckout(checkoutId)).some(d => !d.refused && (!isTerminal(d.state) || d.followUpsDone !== true))) throw new LossError('dispute_open', 409);
      let loss = await this.losses.get(lossId);
      if (loss && loss.amountCents !== cents) throw new LossError('loss_exists_conflict', 409);
      if (loss?.posting?.status === 'posted') { this.stats.exists++; return { status: 'exists', loss }; }
      if (loss && loss.posting?.status !== 'pending') throw new LossError('loss_exists_conflict', 409);   // refused / imbalanced: an analyst matter, never a silent retry
      const capacity = await this.capacityCents({ checkout, exceptLossId: lossId });
      if (cents > capacity) { this.stats.refused++; throw new LossError('over_checkout_amount', 422); }
      const now = this._now();
      if (!loss) {
        const score = await this.scores.get(checkoutId);
        loss = {
          lossId, source: kind, basis: 'analyst', amountCents: cents, amountUsd: usdOf(cents), currency: 'USD', checkoutId, disputeId: null, merchantId: checkout.merchantId ?? null,
          analystReason: reasonCode, reviewerId, attribution: attributionOf({ checkout, score }), posting: { kind, postingKey: postingKeyFor(kind, checkoutId), status: 'pending', amountCents: cents, at: now },
          journalEntryIds: [], sourceRef: null, subjectKind: null, ts: now, runId: checkout.runId ?? null, simulated: checkout.simulated === true, recordedAt: now, attention: null
        };
        await this.losses.put(loss);   // write-ahead
      }
      let r;
      try {
        r = await this.ledger.post({ kind, ref: checkoutId, amountCents: cents, maxCents: capacity, simulated: loss.simulated });
      } catch (err) {
        if (err instanceof PostingRefused) {
          // A14: a refused posting (key_conflict included) is final: flagged for an analyst, never retried.
          await this.losses.update({ ...loss, posting: { ...loss.posting, status: 'refused', code: err.code }, attention: `posting_refused:${err.code}` });
          this.stats.refused++;
          throw new LossError(err.code, 422);
        }
        this._fail(err);
        throw err;
      }
      loss = { ...loss, posting: r.record, journalEntryIds: r.record.status === 'posted' ? [...r.record.entryIds] : [], ...(r.status === 'imbalanced' ? { attention: 'ledger_imbalanced' } : {}) };
      await this.losses.update(loss);
      if (r.status === 'imbalanced') { this.stats.failed++; throw new LossError('ledger_imbalanced', 409); }
      this.stats.recorded++;
      loss = { ...loss, riskEvent: await this._riskEvent(loss) };
      await this.losses.update(loss);
      notifyAudit(this.getAudit(), { type: AUDIT_TYPE[kind], actor: reviewerId, subject: { kind: 'checkout', id: checkoutId }, summary: { lossId, source: kind, amountUsd: loss.amountUsd, reason: reasonCode, postingRef: r.record.postingKey }, refs: [lossId, checkoutId] });
      return { status: 'recorded', loss };
    });
  }

  status() { return { ...this.stats }; }
}
