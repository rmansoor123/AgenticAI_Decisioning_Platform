// backend/services/kya/simulator/dispute-event.js — the card network, simulated (plan K4 Task 5): the dispute an account holder files on
// an agent purchase, as an event on payments.disputes. What it needs of Payments is restated here, because KYA does not import it;
// gateway/__tests__/kya-dispute-event.test.js compares every value and puts the events through the real schema. The event names no
// cause: it has the same fields, the same delays and the same form of ids whatever is behind it.
import { createHash } from 'crypto';
import { toUpperLetters } from '../../../agents/core/agent-identity/ids.js';
import { PAYMENTS_CURRENCY } from '../constants.js';
import { seedOf } from './ids.js';

export const PAYMENTS_DISPUTES_TOPIC = 'payments.disputes';
/** The network of each invented card a principal can have (payment-event.js). */
export const NETWORK_OF_BIN = Object.freeze({ 990001: 'visa', 990002: 'mastercard', 990005: 'visa', 990008: 'mastercard', 990011: 'visa' });
export const REASON_CODES = Object.freeze({
  visa: Object.freeze({ fraud: '10.4', not_received: '13.1', not_as_described: '13.3' }),
  mastercard: Object.freeze({ fraud: '4837', not_received: '4855', not_as_described: '4853' })
});
/** In simulated days. */
export const RESPONSE_DAYS = Object.freeze({ fraud: 20, not_received: 30, not_as_described: 30 });
export const DECISION_DAYS = 5;
export const DELAY_DAYS = Object.freeze([2, 25]);
export const DISPUTE_KEYS = Object.freeze(['schemaVersion', 'eventId', 'disputeRef', 'checkoutId', 'runId', 'simulated', 'network', 'reasonCode', 'amount', 'openedAt', 'dueAt', 'dayMs']);

const letters = (...parts) => toUpperLetters(createHash('sha256').update(seedOf(...parts)).digest('hex')).slice(0, 16);
/** `n`: its place among the disputes of the run, by delay. */
export const disputeIdsFor = (runId, n) => ({ eventId: `PDE-${letters('dispute-event', runId, n)}`, disputeRef: `PDR-${letters('dispute-ref', runId, n)}` });

/** `dispute`: a planned dispute with the `checkoutId` it is about. */
export function disputeEventFor({ runId, dispute, openedMs, dayMs }) {
  return {
    schemaVersion: 1, eventId: dispute.eventId, disputeRef: dispute.disputeRef, checkoutId: dispute.checkoutId, runId, simulated: true, network: dispute.network, reasonCode: dispute.reasonCode,
    amount: { value: dispute.amountCents / 100, currency: PAYMENTS_CURRENCY }, openedAt: new Date(openedMs).toISOString(), dueAt: new Date(openedMs + dispute.responseDays * dayMs).toISOString(), dayMs
  };
}
