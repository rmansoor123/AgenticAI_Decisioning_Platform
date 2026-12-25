// backend/services/kya/simulator/payment-event.js — the platform's checkout service, simulated (plan K2 Task 6): it holds what
// KYA never sees (card, device, addresses), hands each agent checkout to Payments and sends the issuer's decision. Every value
// is a hash of the run id and an ordinal: invented cards on invented BINs, addresses only as hashes, IPs only from the
// documentation ranges. Nothing depends on a label. The formats are restated from Payments, which KYA does not import; a test of
// the gateway puts these events through the real schemas.
import { createHash } from 'crypto';
import { toUpperLetters } from '../../../agents/core/agent-identity/ids.js';
import { PAYMENTS_ISSUER_TOPIC, SIM_RUN_ID_RE } from '../constants.js';
import { handOffCheckout } from '../checkout-handoff.js';
import { seedOf } from './ids.js';

/** Synthetic BINs of the Payments table and the country each one is issued in. */
const BINS = Object.freeze([['990001', 'US'], ['990002', 'US'], ['990005', 'GB'], ['990008', 'DE'], ['990011', 'FR']]);
const DOCUMENTATION_NETS = Object.freeze(['192.0.2', '198.51.100', '203.0.113']);
const RESALE_CLASS = Object.freeze({ books: 'low', grocery: 'low', fashion: 'medium', home: 'medium', toys: 'medium', electronics: 'high' });
const APPROVED_PERCENT = 92;
const DAY_MS = 86400000;
/** Every answer of handOffCheckout. Only `submitted` means that Payments got the checkout from this call. */
export const HANDOFF_STATUSES = Object.freeze([
  'submitted', 'already_submitted', 'publish_unknown', 'event_invalid', 'verification_missing', 'amount_mismatch', 'amount_unknown', 'run_mismatch',
  'currency_unsupported', 'not_submitted', 'dependency_unavailable', 'reservation_missing', 'already_final', 'merchant_mismatch', 'claims_full'
]);

const digest = (...parts) => createHash('sha256').update(seedOf(...parts)).digest();
const letters = (n, ...parts) => toUpperLetters(digest(...parts).toString('hex')).slice(0, n);
/** A whole number from lo to hi. */
const number = (lo, hi, ...parts) => lo + (digest(...parts).readUInt32BE(0) % (hi - lo + 1));

function runStartMs(runId) {
  if (!SIM_RUN_ID_RE.test(runId)) throw Object.assign(new Error('run_id_invalid'), { code: 'run_id_invalid' });
  const [, y, mo, d, h, mi] = /_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)$/.exec(runId);
  return Date.parse(`${y}-${mo}-${d}T${h}:${mi}:00.000Z`);
}

/** A payments.checkout value without `checkoutId` and `agentRequestRef`, which the hand-over sets. `checkout` is what the agent
 *  signed: its counterparty is the merchant. `n` is the ordinal of the plan step. */
export function paymentEventFor({ runId, principal: { ordinal, principalId }, checkout, n, nowMs }) {
  const of = (what) => [`payment-${what}`, runId, ordinal];
  const [bin, country] = BINS[number(0, BINS.length - 1, ...of('bin'))];
  const address = { hash: `adr_${letters(32, ...of('address')).toLowerCase()}`, country };
  return {
    schemaVersion: 1, eventId: `PCE-${letters(16, 'payment-checkout-event', runId, n)}`, ts: new Date(nowMs).toISOString(), runId, simulated: true, buyerId: principalId,
    account: { createdAt: new Date(runStartMs(runId) - number(200, 900, ...of('account')) * DAY_MS).toISOString(), country }, merchantId: checkout.counterparty,
    card: { token: `ctok_${letters(24, ...of('card')).toLowerCase()}`, fingerprint: `cfp_${letters(32, ...of('fingerprint')).toLowerCase()}`, bin, last4: String(number(0, 9999, ...of('last4'))).padStart(4, '0') },
    device: { fingerprint: `dv_${letters(24, ...of('device')).toLowerCase()}` },
    ip: `${DOCUMENTATION_NETS[number(0, 2, ...of('net'))]}.${number(1, 254, ...of('host'))}`, network: { ipCountry: country, networkType: 'residential' },
    billing: address, shipping: { ...address },
    amount: { value: checkout.amountCents / 100, currency: checkout.currency },
    items: { count: number(1, 3, 'payment-items', runId, n), resaleClass: RESALE_CLASS[checkout.category] ?? 'medium' }, channel: 'web'
  };
}

export function issuerEventFor({ runId, principalId, checkoutId, n, nowMs }) {
  const approved = number(0, 99, 'payment-decision', runId, n) < APPROVED_PERCENT;
  return {
    schemaVersion: 1, eventId: `PIE-${letters(16, 'payment-issuer-event', runId, n)}`, checkoutId, ts: new Date(nowMs).toISOString(), runId, simulated: true, buyerId: principalId,
    decision: approved ? 'approved' : 'declined', responseCode: approved ? '00' : '51', threeDS: { outcome: 'not_attempted' }, liabilityShift: false
  };
}

/** `onCheckout` for the runner, and what became of each checkout: `handoffs`, step id -> { status, issuer } (issuer: the decision
 *  sent, null for none). A hand-over that throws or never ends leaves no entry, which the scorer reports as missing. The runner
 *  calls it only when all answers of a burst are in, so no decision on one race purchase can make room for another. */
export function createHandOvers({ plan, stores, publish, clock = Date.now, handOff = handOffCheckout, ...options }) {
  const handoffs = new Map();
  const steps = new Map(plan.steps.map(s => [s.stepId, s]));
  async function onCheckout({ step, outcome, request }) {
    const { principal: ordinal } = step.of ? steps.get(step.of) : step;
    const principal = plan.world.principals[ordinal];
    const n = Number(step.stepId.slice(2));
    const checkout = JSON.parse(request.body.toString());
    const event = paymentEventFor({ runId: plan.runId, principal, checkout, n, nowMs: clock() });
    const { status, checkoutId } = await handOff({ stores, publish, clock, requestId: outcome.requestId, event, ...options });
    if (status !== 'submitted') { handoffs.set(step.stepId, { status, issuer: null }); return; }
    const decision = issuerEventFor({ runId: plan.runId, principalId: principal.principalId, checkoutId, n, nowMs: clock() });
    await publish(PAYMENTS_ISSUER_TOPIC, principal.principalId, decision);
    handoffs.set(step.stepId, { status, issuer: decision.decision });
  }
  return { onCheckout, handoffs };
}
