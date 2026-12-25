// backend/services/kya/checkout-handoff.js — hands a verified agent checkout to Payments (plan K2 ruling 1). Called by the
// checkout service, which holds the card, device and addresses; KYA never does. It waits for the verification row, compares the
// checkout with what the agent signed, sets the checkout id and the request reference itself and publishes. It fails closed:
// when anything is missing, late or different, nothing is published. The answer is a status, never a value.
import { PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_CURRENCY, REQUEST_ID_RE } from './constants.js';
import { checkoutIdFor, verificationIdFor } from './ids.js';

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const isText = (v) => typeof v === 'string' && v !== '';

/** The whole cents of `amount`, or null: a value that is no positive amount in cents is not rounded to one. */
function centsOf(amount) {
  const value = amount?.value;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && Math.abs(cents - value * 100) < 1e-6 ? cents : null;
}

/** The caller's event as plain data of its own (a change made while waiting is not sent), or null when it cannot be used. */
function copyOf(event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event) || 'agentRequestRef' in event || 'checkoutId' in event) return null;
  try {
    const copy = structuredClone(event);
    return isText(copy.buyerId) ? copy : null;
  } catch { return null; }
}

/** The row, or null once `waitMs` is over. The steps are counted too, so it ends on a clock that stands still. */
async function verificationWithin({ stores, requestId, waitMs, stepMs, sleep, clock }) {
  const until = clock() + waitMs;
  for (let steps = Math.floor(waitMs / stepMs); ; steps--) {
    let row = null;
    try { row = await stores.verifications.get(verificationIdFor(requestId)); } catch { /* read again */ }
    if (clock() > until) return null;
    if (row) return row;
    if (steps <= 0) return null;
    await sleep(stepMs);
  }
}

/** `publish(topic, key, value)` is awaited. `event` is a payments.checkout value without `checkoutId` and `agentRequestRef`.
 *  -> { status: 'submitted', checkoutId } or, with nothing published, { status } of event_invalid, verification_missing,
 *  amount_mismatch, run_mismatch, currency_unsupported, not_submitted (with `decision`), reservation_missing, already_final,
 *  merchant_mismatch; publish_failed: the send failed. A refused checkout holds no reservation, so it has no counterparty to
 *  compare, and no amount when its event was lost. */
export async function handOffCheckout({ stores, publish, requestId, event, waitMs = 15000, stepMs = 200, sleep = wait, clock = Date.now }) {
  const value = copyOf(event);
  if (!value || !REQUEST_ID_RE.test(String(requestId))) return { status: 'event_invalid' };
  const v = await verificationWithin({ stores, requestId, waitMs, stepMs, sleep, clock });
  if (!v) return { status: 'verification_missing' };

  const cents = centsOf(value.amount);
  if (cents === null || (v.amountCents !== null && cents !== v.amountCents)) return { status: 'amount_mismatch' };
  if ((value.runId ?? null) !== v.runId || (value.simulated === true) !== v.simulated) return { status: 'run_mismatch' };
  if (value.amount.currency !== PAYMENTS_CURRENCY || (v.currency !== null && v.currency !== PAYMENTS_CURRENCY)) return { status: 'currency_unsupported' };
  if (v.decision !== 'submit') return { status: 'not_submitted', decision: v.decision };
  if (v.reservationId || v.result === 'verified') {
    let reservation;
    try { reservation = (await stores.mandates.get(v.mandateId))?.reservations?.[v.reservationId]; } catch { /* answered below */ }
    if (!reservation) return { status: 'reservation_missing' };
    if (reservation.state !== undefined || v.outcome !== null) return { status: 'already_final' };   // a released one holds no money
    if (!isText(reservation.counterparty) || value.merchantId !== reservation.counterparty) return { status: 'merchant_mismatch' };
  }
  const checkoutId = checkoutIdFor(requestId);
  try { await publish(PAYMENTS_CHECKOUT_TOPIC, value.buyerId, { ...value, checkoutId, agentRequestRef: requestId }); } catch { return { status: 'publish_failed' }; }
  return { status: 'submitted', checkoutId };
}
