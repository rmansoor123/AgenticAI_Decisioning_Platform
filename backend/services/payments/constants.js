// backend/services/payments/constants.js — Payments wiring constants (defined once, F5). Topics derive from the streaming
// privacy guard, so the producer, the consumer and the "never bridged" rule cannot drift apart.
export { PAYMENTS_CHECKOUT_TOPIC as CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC as ISSUER_TOPIC, PAYMENTS_DISPUTES_TOPIC as DISPUTES_TOPIC } from '../../streaming/private-topics.js';
export { RUN_ID_RE, ENTITY_ID_RE } from '../../agents/core/account-security/event-schema.js';
export { CHECKOUT_ID_RE, TS_RE } from '../../agents/core/payment-risk/event-schema.js';
export { errorCode } from '../../agents/core/account-security/fields.js';
export { CODE_RE } from '../ato/constants.js';

export const INGESTION_GROUP = 'payments-ingestion';    // KafkaJS groups payments-ingestion-payments-checkout / -payments-issuer
export const ACCOUNT_FIELD = 'buyerId';                 // the wire and storage name of the paying account
export const BUYER_ID_RE = /^BYR-[A-Za-z0-9]{4,40}$/;
export const SIM_RUN_PREFIX = 'PSIM-';
export const RISK_EVENT_DOMAIN = 'payments';
export const RISK_EVENT_TYPE = 'CHECKOUT_SCORED';       // spec §9 kind checkout_scored, in the existing upper-case convention
export const RISK_EVENT_BANDS = Object.freeze(['high', 'critical']);
export const RISK_EVENTS_MAX_PER_HOUR = 1000;

/** Final fix I1: ingestion waits only for the synchronous hand-off (admission); this bound is its backstop, and a step whose
 *  own run in the executor FIFO exceeds it counts as slow for the circuit breaker (plan P2 ruling 9). */
export const PREVENTION_TIMEOUT_MS = 2000;
/** Circuit breaker of the prevention pipeline (review I1): P1 ingestion never degrades because of prevention. Pass 1 (and
 *  the issuer settle) is skipped at once while the executor queue holds this many items, or for the cool-down after this
 *  many consecutive slow (> PREVENTION_TIMEOUT_MS) or failed steps; then one probe half-opens it. */
/** Controller ruling (final fix I1 follow-up): with the admission-only hand-off a normal Kafka backlog burst (P1's live run
 *  ingested ~700 checkouts in seconds) queues hundreds of steps, so the queue-full bound is 5,000 queued steps. Memory-bounded:
 *  each entry is a small reference (a closure over the checkout row already in memory); steps are skipped only under extreme
 *  overload. The slow-step breaker is unchanged. */
export const PREVENTION_MAX_QUEUE_DEPTH = 5000;
export const PREVENTION_BREAKER_FAILURES = 3;
export const PREVENTION_BREAKER_COOLDOWN_MS = 30000;

/** The grey-zone agent's stored result version and the agent it wraps (plan P2 ruling 14). */
export const AGENT_REVIEW_VERSION = 'pay-grey-review-v1';
/** Code shape of an escalation marker on a stored grey review (policy ids such as POL-004, or a fixed code). */
export const ESCALATION_CODE_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const REVIEW_AGENT_ID = 'PAYMENT_RISK';

/** Plan P3 ruling 11: dispute and loss risk events, merchant-keyed like CHECKOUT_SCORED; no risk-profile weight (deferred). */
export const DISPUTE_RISK_EVENT_TYPES = Object.freeze({ DISPUTE_LOST: 'DISPUTE_LOST', LOSS_POSTED: 'LOSS_POSTED' });

/** Plan P3 ruling 12: dispute cases in the existing case queue (written directly, gated, moved only by the disputes API). */
export const DISPUTE_CASE_TYPE = 'payments_dispute';
export const DISPUTE_CASE_CHECKPOINT = 'PAYMENTS_DISPUTE';
export const isDisputeCase = (c) => c?.type === DISPUTE_CASE_TYPE;

/** Plan P3 Task 10: the payments.disputes consumer group and the ATO funds_lost mirror interval. */
export const DISPUTES_GROUP = 'payments-disputes';   // KafkaJS group payments-disputes-payments-disputes
export const ATO_LOSS_SYNC_MS = 60000;
