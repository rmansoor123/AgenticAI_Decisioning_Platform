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

/** Ingestion waits at most this long for the prevention hook, then lets it settle in the background (plan P2 ruling 9). */
export const PREVENTION_TIMEOUT_MS = 2000;
/** Circuit breaker of the prevention pipeline (review I1): P1 ingestion never degrades because of prevention. Pass 1 (and
 *  the issuer settle) is skipped at once while the executor queue holds this many items, or for the cool-down after this
 *  many consecutive slow (> PREVENTION_TIMEOUT_MS) or failed steps; then one probe half-opens it. */
export const PREVENTION_MAX_QUEUE_DEPTH = 50;
export const PREVENTION_BREAKER_FAILURES = 3;
export const PREVENTION_BREAKER_COOLDOWN_MS = 30000;

/** The grey-zone agent's stored result version and the agent it wraps (plan P2 ruling 14). */
export const AGENT_REVIEW_VERSION = 'pay-grey-review-v1';
export const REVIEW_AGENT_ID = 'PAYMENT_RISK';
