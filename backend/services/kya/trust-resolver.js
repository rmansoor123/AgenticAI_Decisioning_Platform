// backend/services/kya/trust-resolver.js — answers Payments' question "what does KYA know about this checkout's request
// reference?" (plan K2, "Interfaces for K3 and K4"). The gateway passes it on; neither domain imports the other. A reference is
// good for the one checkout, amount, run and merchant it was signed for: anywhere else the answer is `invalid`
// (agent_ref_mismatch). null: KYA or its verification is off, or there is no such verification.
import { VERIFICATION_VERSION } from '../../agents/core/agent-identity/verification.js';
import { PAYMENTS_CURRENCY } from './constants.js';
import { requestIdOfCheckout, verificationIdFor } from './ids.js';

const mismatch = () => ({ version: VERIFICATION_VERSION, result: 'invalid', mandateCheck: 'not_checked', headroom: null, operatorStanding: 'unknown', hijackLevel: 0, codes: ['agent_ref_mismatch'] });

export function createTrustResolver({ getRuntime }) {
  return {
    /** `merchantId` is optional; without it a checkout for another merchant cannot be recognised here (only the hand-over
     *  checks it). A failed read is thrown: the caller treats that as unavailable. */
    async resolve({ requestRef, checkoutId, amountCents, runId, merchantId = undefined }) {
      const services = getRuntime()?.services;
      if (!services?.verification) return null;
      if (requestIdOfCheckout(checkoutId) === null || requestIdOfCheckout(checkoutId) !== requestRef) return mismatch();
      const v = await services.stores.verifications.get(verificationIdFor(requestRef));
      if (!v) return null;
      if (v.runId !== (runId ?? null) || (v.currency !== null && v.currency !== PAYMENTS_CURRENCY)) return mismatch();
      if (v.amountCents !== null && v.amountCents !== amountCents) return mismatch();
      if (v.result === 'verified') {
        if (v.decision !== 'submit' || v.amountCents === null) return mismatch();   // a duplicate: its reservation pays for another checkout
        if (merchantId !== undefined) {
          const reservation = (await services.stores.mandates.get(v.mandateId))?.reservations?.[v.reservationId];
          if (!reservation || reservation.counterparty !== merchantId) return mismatch();
        }
      }
      return { version: v.version, result: v.result, mandateCheck: v.mandateCheck, headroom: v.headroom, operatorStanding: v.operatorStanding, hijackLevel: v.hijack.level, codes: [...v.codes] };
    }
  };
}
