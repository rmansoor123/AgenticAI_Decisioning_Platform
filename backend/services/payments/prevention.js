// backend/services/payments/prevention.js
/**
 * Payments prevention pipeline (spec §6; plan P2 rulings 5, 9, 14, 16). Pass 1 runs inside ingestion's serial loop right
 * after the commit marker, on the deterministic band and the raw feature values ingestion holds in memory (never stored);
 * grey checkouts are offered to the capped grey-zone reviewer (off by default); the issuer merge settles pending liability.
 * Pass 2 (Task 7) runs only when the agent raises grey -> high. The executor writes pay_actions / pay_holds only. A rollup
 * timer flushes quiet would-have counts to the audit log; stop flushes and stops the reviewer. Never throws to ingestion
 * (the executor never throws; ingestion bounds and counts the hook).
 * Amendments: the executor always gets a canonical UTC ISO ts (A20; pay_actions.ts is compared as text); a pass 1 that
 * lands after the issuer merge settles its own pending rows from the stored checkout (A13); a decide_timeout is state
 * unknown, so a decision is never retried (A21: the executor answers [] and first-decision-wins still holds).
 */
import { canonicalInstant } from '../../agents/core/payment-risk/actions.js';
import { PaymentsExecutor } from './executor.js';
import { CheckoutStore, ScoreStore } from './stores.js';
import { errorCode } from './constants.js';

export const ROLLUP_TIMER_MS = 60000;

export class PaymentsPrevention {
  constructor({ executor, checkouts, scores, reviewer = null, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { executor, checkouts, scores, reviewer, clock, log });
    this.timer = null;
    this.stats = { checkouts: 0, issuers: 0, reviewsQueued: 0, agentStored: 0, agentRaised: 0, agentFailed: 0 };
  }

  async onCheckout({ checkout, score, raw = null }) {
    this.stats.checkouts++;
    // A20: canonical UTC ISO (Z, milliseconds) or null; a null instant prices the row but places no hold (executor fail safe).
    const c = { ...checkout, ts: canonicalInstant(checkout?.ts) };
    const records = await this.executor.decide({ checkout: c, score, band: score?.band, basis: 'deterministic', raw });
    // A13: rows priced before the issuer result are 'pending'; if the issuer merged while pass 1 ran (or timed out in
    // ingestion and settled late), its onIssuer settle found nothing to settle, so settle from the stored row now.
    if (records.some(r => r.liability?.carrier === 'pending')) {
      try {
        const latest = await this.checkouts.get(c.checkoutId);
        if (latest?.issuer) await this.executor.settleLiability(latest);
      } catch (err) { this.log(`[payments] prevention settle read failed for ${c.checkoutId}: ${errorCode(err)}`); }
    }
    if (score?.band === 'grey' && this.reviewer) {
      this.stats.reviewsQueued++;
      try {
        this.reviewer.enqueue({ checkoutId: c.checkoutId, runId: c.runId ?? null, raw }, (review) => this.onReviewSettled(c.checkoutId, review));
      } catch (err) { this.log(`[payments] review enqueue failed for ${c.checkoutId}: ${errorCode(err)}`); }
    }
    return records;
  }

  async onIssuer(checkout) {
    this.stats.issuers++;
    return this.executor.settleLiability(checkout);
  }

  /** Task 7: stores the agent result beside the deterministic score and runs pass 2 on a raise. */
  async onReviewSettled(_checkoutId, _review) { return null; }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.executor.flushRollup(); } catch { /* counted by the executor */ } }, ROLLUP_TIMER_MS);
    this.timer.unref?.();
  }

  async stop({ timeoutMs = 5000 } = {}) {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    try { await this.reviewer?.stop?.({ timeoutMs }); } catch (err) { this.log(`[payments] reviewer stop failed: ${errorCode(err)}`); }
    this.executor.flushRollup();
  }

  status() {
    let review = null;
    try { review = this.reviewer?.status?.() ?? null; } catch { review = { statusError: 'reviewer_status_failed' }; }
    return { ...this.executor.status(), ...this.stats, killSwitch: this.executor.killSwitchOn(), review };
  }
}

export function createPaymentsPrevention({ getDb, getRegistry = () => null, getControls = () => null, getAudit = () => null, reviewer = null, config, clock, log }) {
  const executor = new PaymentsExecutor({ getDb, getRegistry, getControls, getAudit, ...(config ? { config } : {}), ...(clock ? { clock } : {}), ...(log ? { log } : {}) });
  return new PaymentsPrevention({ executor, checkouts: new CheckoutStore({ getDb }), scores: new ScoreStore({ getDb }), reviewer, ...(clock ? { clock } : {}), ...(log ? { log } : {}) });
}
