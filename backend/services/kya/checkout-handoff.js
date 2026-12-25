// backend/services/kya/checkout-handoff.js — hands a verified agent checkout to Payments (plan K2 ruling 1). Called by the
// checkout service, which holds the card, device and addresses; KYA never does. It waits for the verification row, compares the
// checkout with what the agent signed, sets the checkout id and the request reference itself and publishes. It fails closed:
// when anything is missing, late or different, nothing is published. The answer is a status, never a value.
// A checkout is published once: a claim per request id is taken before the publish. The claims live in this process only and do
// not survive a restart; Payments still scores a checkout id once.
import { createHash } from 'crypto';
import { PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_CURRENCY, REQUEST_ID_RE } from './constants.js';
import { checkoutIdFor, verificationIdFor } from './ids.js';
import { withTimeout } from './timeouts.js';

/** Most claims held, those of calls in progress included. A full map gives up only claims whose reservation is final, and refuses when it finds none. */
export const MAX_CLAIMS = 100000;
export const PUBLISH_TIMEOUT_MS = 10000;
/** Claims looked at per call when the map is full. */
const RELEASE_SCAN = 50;
const CLAIMS = new Map();   // request id -> { state: 'sending' | 'sent' | 'unknown', print }
/** claims -> { calls: request id -> hand-overs in progress, booked: calls that found room and have not taken their claim yet }. */
const FLIGHTS = new WeakMap();
function flightsOf(claims) {
  if (!FLIGHTS.has(claims)) FLIGHTS.set(claims, { calls: new Map(), booked: 0 });
  return FLIGHTS.get(claims);
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const isText = (v) => typeof v === 'string' && v !== '';
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The whole cents of `amount`, or null: a value that is no positive amount in cents is not rounded to one. */
function centsOf(amount) {
  const value = amount?.value;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && Math.abs(cents - value * 100) < 1e-6 ? cents : null;
}

/** A hash of the event as it is sent, whatever the order of its keys: the claim must not hold card or device data. */
function printOf(value) {
  const sorted = (_k, v) => (isPlain(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
  return createHash('sha256').update(JSON.stringify(value, sorted)).digest('hex');
}

/** The caller's event as plain data of its own (a change made while waiting is not sent) and its hash, or null when it cannot
 *  be used. */
function copyOf(event) {
  if (!isPlain(event) || 'agentRequestRef' in event || 'checkoutId' in event) return null;
  try {
    const value = structuredClone(event);
    return isText(value.buyerId) && isText(value.eventId) ? { value, print: printOf(value) } : null;
  } catch { return null; }
}

/** Reads until `read` gives a row or the time is over -> { row, failed }: `failed` when the last read failed or came too late.
 *  With `once` a missing row is an answer; only a failed read is repeated. The steps are counted too, so it ends on a clock that
 *  stands still. */
async function readWithin(budget, read, { once = false } = {}) {
  for (;;) {
    let row = null; let failed = false;
    try { row = (await read()) ?? null; } catch { failed = true; }
    if (budget.clock() > budget.until) return { row: null, failed: true };
    if (row || (once && !failed) || budget.steps <= 0) return { row, failed };
    budget.steps--;
    await budget.sleep(budget.stepMs);
  }
}

/** Books room for one more claim, or answers false. The booking counts until the caller takes it (`booked--`). A claim is
 *  dropped only when its reservation is final and no hand-over of that request is in progress: such a call may have read the
 *  reservation while it was open, and would publish again without the claim. Those looked at move to the end, so that the next
 *  call looks at others. A refused checkout has no reservation: its claim stays. */
async function makeRoom({ claims, maxClaims, stores }) {
  const flights = flightsOf(claims);
  const book = () => { if (claims.size + flights.booked >= maxClaims) return false; flights.booked++; return true; };
  if (book()) return true;
  for (const requestId of [...claims.keys()].slice(0, RELEASE_SCAN)) {
    let state;
    try {
      const v = await stores.verifications.get(verificationIdFor(requestId));
      state = v?.reservationId ? (await stores.mandates.get(v.mandateId))?.reservations?.[v.reservationId]?.state : undefined;
    } catch { return false; }
    const claim = claims.get(requestId);
    if (!claim) continue;
    claims.delete(requestId);
    if (state === undefined || flights.calls.has(requestId)) claims.set(requestId, claim);
    else if (book()) return true;
  }
  return book();
}

/** `publish(topic, key, value)` is awaited, at most `publishTimeoutMs`. `event` is a payments.checkout value without
 *  `checkoutId` and `agentRequestRef`. -> { status: 'submitted', checkoutId }, or { status }:
 *   - nothing published: event_invalid, verification_missing, amount_mismatch, amount_unknown (KYA never learned the signed
 *     amount), run_mismatch, currency_unsupported, not_submitted (with `decision`), dependency_unavailable (the mandate could not
 *     be read), reservation_missing, already_final, merchant_mismatch, claims_full;
 *   - already_submitted: an earlier or concurrent call published this checkout, or is doing so; this one published nothing;
 *   - publish_unknown: a send failed or was not acknowledged, so it may have arrived. Only the identical event may be sent again;
 *     another one gets this answer too, and is not sent.
 *  A refused checkout holds no reservation, so it has no counterparty to compare. */
export async function handOffCheckout({ claims = CLAIMS, ...options }) {
  const { requestId } = options;
  const { calls } = flightsOf(claims);
  calls.set(requestId, (calls.get(requestId) ?? 0) + 1);
  try { return await handOff({ ...options, claims }); } finally {
    if (calls.get(requestId) === 1) calls.delete(requestId); else calls.set(requestId, calls.get(requestId) - 1);
  }
}

async function handOff({ stores, publish, requestId, event, waitMs = 15000, stepMs = 200, publishTimeoutMs = PUBLISH_TIMEOUT_MS, sleep = wait, clock = Date.now, claims, maxClaims = MAX_CLAIMS }) {
  const copy = copyOf(event);
  if (!copy || !REQUEST_ID_RE.test(String(requestId))) return { status: 'event_invalid' };
  const { value, print } = copy;
  const budget = { until: clock() + waitMs, steps: Math.floor(waitMs / stepMs), stepMs, sleep, clock };
  const { row: v } = await readWithin(budget, () => stores.verifications.get(verificationIdFor(requestId)));
  if (!v) return { status: 'verification_missing' };

  const cents = centsOf(value.amount);
  if (cents === null) return { status: 'amount_mismatch' };
  if (v.amountCents === null) return { status: 'amount_unknown' };
  if (cents !== v.amountCents) return { status: 'amount_mismatch' };
  if ((value.runId ?? null) !== v.runId || (value.simulated === true) !== v.simulated) return { status: 'run_mismatch' };
  if (value.amount.currency !== PAYMENTS_CURRENCY || (v.currency !== null && v.currency !== PAYMENTS_CURRENCY)) return { status: 'currency_unsupported' };
  if (v.decision !== 'submit') return { status: 'not_submitted', decision: v.decision };
  if (v.reservationId || v.result === 'verified') {
    const { row: mandate, failed } = await readWithin(budget, () => stores.mandates.get(v.mandateId), { once: true });
    if (failed) return { status: 'dependency_unavailable' };
    const reservation = mandate?.reservations?.[v.reservationId];
    if (!reservation) return { status: 'reservation_missing' };
    if (reservation.state !== undefined || v.outcome !== null) return { status: 'already_final' };   // a released one holds no money
    if (!isText(reservation.counterparty) || value.merchantId !== reservation.counterparty) return { status: 'merchant_mismatch' };
  }

  if (!claims.has(requestId)) {
    if (!(await makeRoom({ claims, maxClaims, stores }))) return { status: 'claims_full' };
    flightsOf(claims).booked--;   // taken below, before anything else can run
  }
  // From here to the publish nothing is awaited: of two calls at once only one takes the claim.
  const earlier = claims.get(requestId);
  if (earlier && earlier.state !== 'unknown') return { status: 'already_submitted' };
  if (earlier && earlier.print !== print) return { status: 'publish_unknown' };
  const claim = earlier ?? { state: null, print };
  claim.state = 'sending';
  claims.set(requestId, claim);
  const checkoutId = checkoutIdFor(requestId);
  const sent = (async () => { await publish(PAYMENTS_CHECKOUT_TOPIC, value.buyerId, { ...value, checkoutId, agentRequestRef: requestId }); claim.state = 'sent'; })();
  try { await withTimeout(sent, publishTimeoutMs, 'publish_timeout'); } catch {
    if (claim.state !== 'sent') claim.state = 'unknown';   // an acknowledgement that still comes makes it `sent`
    return { status: 'publish_unknown' };
  }
  return { status: 'submitted', checkoutId };
}
