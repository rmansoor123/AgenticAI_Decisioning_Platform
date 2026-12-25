// backend/services/kya/simulator/payment-event.js — the platform's checkout service, simulated (plan K2 Task 6): it holds what
// KYA never sees (card, device, addresses), hands each agent checkout to Payments and sends the issuer's decision. Every value
// is a hash of the run id and an ordinal (the principal's; in a commerce plan, those of the instrument, device and destination of the
// purchase): invented cards on invented BINs, addresses only as hashes, IPs only from the
// documentation ranges. Nothing depends on a label. The formats are restated from Payments, which KYA does not import; a test of
// the gateway puts these events through the real schemas.
import { createHash } from 'crypto';
import { toUpperLetters } from '../../../agents/core/agent-identity/ids.js';
import { PAYMENTS_ISSUER_TOPIC, SIM_RUN_ID_RE } from '../constants.js';
import { handOffCheckout } from '../checkout-handoff.js';
import { RESALE_CLASS } from './catalog.js';
import { seedOf } from './ids.js';

/** Synthetic BINs of the Payments table and the country each one is issued in. */
const BINS = Object.freeze([['990001', 'US'], ['990002', 'US'], ['990005', 'GB'], ['990008', 'DE'], ['990011', 'FR']]);
const DOCUMENTATION_NETS = Object.freeze(['192.0.2', '198.51.100', '203.0.113']);
const APPROVED_PERCENT = 92;
/** For an instrument that is known to work: the rest are declined for the amount or the balance. */
const WORKING_APPROVED_PERCENT = 96;
/** What an issuer answers for a card that does not work: no such card, expired, or no reason given. */
const DEAD_CODES = Object.freeze(['05', '14', '54']);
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

/** What a commerce purchase (plan K3 Task 3) is paid with and sent to: the step's ordinals looked up in the plan's world. null
 *  for any other step: then card, device and address follow from the principal's ordinal. */
export function paymentOf(plan, step) {
  if (!step.payment) return null;
  const { instruments, devices, destinations } = plan.world.infrastructure;
  const { instrument, device, destination } = step.payment;
  return { instrument: { ordinal: instrument, ...instruments[instrument] }, device: { ordinal: device, ...devices[device] }, destination: { ordinal: destination, ...destinations[destination] } };
}

/** Card, device and addresses of a commerce purchase. Its hash inputs never meet those of a principal's ordinal. */
function paymentParts(runId, { instrument, device, destination }) {
  const of = (what, ordinal) => [`payment-${what}`, runId, `c${ordinal}`];
  const address = (ordinal, country) => ({ hash: `adr_${letters(32, ...of('address', ordinal)).toLowerCase()}`, country });
  return {
    card: { token: `ctok_${letters(24, ...of('card', instrument.ordinal)).toLowerCase()}`, fingerprint: `cfp_${letters(32, ...of('fingerprint', instrument.ordinal)).toLowerCase()}`, bin: instrument.bin, last4: String(number(0, 9999, ...of('last4', instrument.ordinal))).padStart(4, '0') },
    device: { fingerprint: `dv_${letters(24, ...of('device', device.ordinal)).toLowerCase()}` },
    ip: `${DOCUMENTATION_NETS[number(0, 2, ...of('net', device.ordinal))]}.${number(1, 254, ...of('host', device.ordinal))}`, network: { ipCountry: device.country, networkType: 'residential' },
    billing: address(instrument.billing, instrument.billingCountry), shipping: address(destination.ordinal, destination.country)
  };
}

/** A payments.checkout value without `checkoutId` and `agentRequestRef`, which the hand-over sets. `checkout` is what the agent
 *  signed: its counterparty is the merchant. `n` is the ordinal of the plan step. `payment`: paymentOf's answer. */
export function paymentEventFor({ runId, principal: { ordinal, principalId, accountDays, home }, checkout, n, nowMs, payment = null }) {
  const of = (what) => [`payment-${what}`, runId, ordinal];
  const [bin, country] = BINS[number(0, BINS.length - 1, ...of('bin'))];
  const address = { hash: `adr_${letters(32, ...of('address')).toLowerCase()}`, country };
  const parts = payment ? paymentParts(runId, payment) : {
    card: { token: `ctok_${letters(24, ...of('card')).toLowerCase()}`, fingerprint: `cfp_${letters(32, ...of('fingerprint')).toLowerCase()}`, bin, last4: String(number(0, 9999, ...of('last4'))).padStart(4, '0') },
    device: { fingerprint: `dv_${letters(24, ...of('device')).toLowerCase()}` },
    ip: `${DOCUMENTATION_NETS[number(0, 2, ...of('net'))]}.${number(1, 254, ...of('host'))}`, network: { ipCountry: country, networkType: 'residential' },
    billing: address, shipping: { ...address }
  };
  const days = payment ? accountDays : number(200, 900, ...of('account'));
  return {
    schemaVersion: 1, eventId: `PCE-${letters(16, 'payment-checkout-event', runId, n)}`, ts: new Date(nowMs).toISOString(), runId, simulated: true, buyerId: principalId,
    account: { createdAt: new Date(runStartMs(runId) - days * DAY_MS).toISOString(), country: payment ? home : country }, merchantId: checkout.counterparty,
    ...parts,
    amount: { value: checkout.amountCents / 100, currency: checkout.currency },
    items: { count: number(1, 3, 'payment-items', runId, n), resaleClass: RESALE_CLASS[checkout.category] ?? 'medium' }, channel: 'web'
  };
}

/** The issuer knows whether the instrument works (`payment`), nothing else about who uses it. */
export function issuerEventFor({ runId, principalId, checkoutId, n, nowMs, payment = null }) {
  const dead = payment !== null && !payment.instrument.works;
  const approved = !dead && number(0, 99, 'payment-decision', runId, n) < (payment ? WORKING_APPROVED_PERCENT : APPROVED_PERCENT);
  const declineCode = dead ? DEAD_CODES[number(0, DEAD_CODES.length - 1, 'payment-decline', runId, payment.instrument.ordinal)] : '51';
  return {
    schemaVersion: 1, eventId: `PIE-${letters(16, 'payment-issuer-event', runId, n)}`, checkoutId, ts: new Date(nowMs).toISOString(), runId, simulated: true, buyerId: principalId,
    decision: approved ? 'approved' : 'declined', responseCode: approved ? '00' : declineCode, threeDS: { outcome: 'not_attempted' }, liabilityShift: false
  };
}

/** `onCheckout` for the runner, and what became of each checkout: `handoffs`, step id -> { status, issuer } (issuer: the decision
 *  sent, null for none). A hand-over that throws or never ends leaves no entry, which the scorer reports as missing. The runner
 *  calls it only when all answers of a burst are in, so no decision on one race purchase can make room for another. */
export function createHandOvers({ plan, stores, publish, clock = Date.now, handOff = handOffCheckout, ...options }) {
  const handoffs = new Map();
  const steps = new Map(plan.steps.map(s => [s.stepId, s]));
  async function onCheckout({ step, outcome, request }) {
    const source = step.of ? steps.get(step.of) : step;
    const principal = plan.world.principals[source.principal];
    const payment = paymentOf(plan, source);
    const n = Number(step.stepId.slice(2));
    const checkout = JSON.parse(request.body.toString());
    const event = paymentEventFor({ runId: plan.runId, principal, checkout, n, nowMs: clock(), payment });
    const { status, checkoutId } = await handOff({ stores, publish, clock, requestId: outcome.requestId, event, ...options });
    if (status !== 'submitted') { handoffs.set(step.stepId, { status, issuer: null }); return; }
    const decision = issuerEventFor({ runId: plan.runId, principalId: principal.principalId, checkoutId, n, nowMs: clock(), payment });
    await publish(PAYMENTS_ISSUER_TOPIC, principal.principalId, decision);
    handoffs.set(step.stepId, { status, issuer: decision.decision });
  }
  return { onCheckout, handoffs };
}
