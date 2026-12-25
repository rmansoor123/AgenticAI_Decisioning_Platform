// backend/services/kya/trust-resolver.js — answers Payments' question "what does KYA know about this checkout's request
// reference?" (plan K2, "Interfaces for K3 and K4"). The gateway passes it on; neither domain imports the other. A reference is
// good for the one checkout, amount, run and merchant it was signed for: anywhere else the answer is `invalid`
// (agent_ref_mismatch). null: KYA or its verification is off, or there is no such verification.
// Plan K3 (ruling S1): a verified checkout that passed every check here is also observed, and the answer then carries two numbers.
// They are an extra: whatever goes wrong there, or takes too long, leaves the answer without them, never fails it and never uses up
// the 250 ms Payments waits.
import { VERIFICATION_VERSION } from '../../agents/core/agent-identity/verification.js';
import { PAYMENTS_CURRENCY } from './constants.js';
import { requestIdOfCheckout, verificationIdFor } from './ids.js';

/** How long the behaviour observer may hold up an answer: its own limit, and what is left of the time since the question. */
export const OBSERVE_WAIT_MS = 80;
export const ANSWER_BUDGET_MS = 200;
/** With less left than this nobody is asked: the observer's own reads need it, and a timer that fires late must not be the answer's. */
export const OBSERVE_MIN_MS = 30;

const mismatch = () => ({ version: VERIFICATION_VERSION, result: 'invalid', mandateCheck: 'not_checked', headroom: null, operatorStanding: 'unknown', hijackLevel: 0, codes: ['agent_ref_mismatch'] });

/** { behaviourRisk, operatorReputation }, or nothing. Never throws. */
async function numbersOf(observer, input, waitMs) {
  try {
    if (waitMs < OBSERVE_MIN_MS) { observer.skippedNoBudget(input.purchase.ts); return {}; }
    const { status, behaviourRisk, operatorReputation } = await observer.observe(input, { waitMs });
    return status === 'ok' ? { behaviourRisk, operatorReputation } : {};
  } catch { return {}; }
}

/** `observeWaitMs`, `budgetMs`: the offline replay waits as long as it takes, so that a busy machine changes no result. */
export function createTrustResolver({ getRuntime, now = () => performance.now(), observeWaitMs = OBSERVE_WAIT_MS, budgetMs = ANSWER_BUDGET_MS }) {
  return {
    /** `merchantId` is optional; without it a checkout for another merchant cannot be recognised here (only the hand-over
     *  checks it). A failed read is thrown: the caller treats that as unavailable. `purchase`: what Payments
     *  tells the observer of the checkout; without it, or without the merchant, nothing is observed. */
    async resolve({ requestRef, checkoutId, amountCents, runId, merchantId = undefined, purchase = null }) {
      const startedAt = now();
      const runtime = getRuntime();
      const services = runtime?.services;
      if (!services?.verification) return null;
      if (requestIdOfCheckout(checkoutId) === null || requestIdOfCheckout(checkoutId) !== requestRef) return mismatch();
      const v = await services.stores.verifications.get(verificationIdFor(requestRef));
      if (!v) return null;
      if (v.runId !== (runId ?? null) || (v.currency !== null && v.currency !== PAYMENTS_CURRENCY)) return mismatch();
      if (v.amountCents !== null && v.amountCents !== amountCents) return mismatch();
      let numbers = {};
      if (v.result === 'verified') {
        if (v.decision !== 'submit' || v.amountCents === null) return mismatch();   // a duplicate: its reservation pays for another checkout
        if (merchantId !== undefined) {
          const mandate = await services.stores.mandates.get(v.mandateId);
          const reservation = mandate?.reservations?.[v.reservationId];
          if (!reservation || reservation.counterparty !== merchantId) return mismatch();
          const observer = runtime.intelligence?.observer;
          if (observer && purchase) numbers = await numbersOf(observer, { verification: v, mandate, counterparty: merchantId, purchase }, Math.min(observeWaitMs, budgetMs - (now() - startedAt)));
        }
      }
      return { version: v.version, result: v.result, mandateCheck: v.mandateCheck, headroom: v.headroom, operatorStanding: v.operatorStanding, hijackLevel: v.hijack.level, codes: [...v.codes], ...numbers };
    }
  };
}
