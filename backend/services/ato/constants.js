// backend/services/ato/constants.js — seller-domain constants for the ATO module (plan ATO-1 rulings 5, 6, 13, 18).
// Derived from the streaming privacy guard's own constant (review T7 I1): the topic ATO produces/consumes is, by
// construction, the topic the engines never bridge to the WebSocket bus.
export { AUTH_EVENTS_TOPIC as AUTH_TOPIC } from '../../streaming/private-topics.js';
export const INGESTION_GROUP = 'ato-ingestion';          // Kafka group id ato-ingestion-auth-events (streaming engine suffix)
export const ACCOUNT_FIELD = 'sellerId';
export const JOURNAL_ACTORS = Object.freeze(['seller', 'analyst', 'system']);
// F5: the id grammars live once in the core validator; the seller wiring re-exports them.
export { RUN_ID_RE, ENTITY_ID_RE as SELLER_ID_RE } from '../../agents/core/account-security/event-schema.js';
export const DEFAULT_WORLD_SEED = 20261212;
// The optional simulator schedule's floor (R10): boot clamps ATO_SIMULATOR_INTERVAL_MS to it without importing the
// simulator (label wall: boot is a detection entry point); simulator/scheduler.js re-exports it as MIN_INTERVAL_MS.
export const SCHEDULER_MIN_INTERVAL_MS = 1_800_000;
// A code-only label for an error (never its message: no PII, no secrets). Lives here, not in ingestion.js, so boot, the
// API and the scheduler can use it without statically loading the scoring config (m8).
export const errorCode = (err) => String(err?.code || err?.name || 'error').slice(0, 64);
export const EVALUATE_EVENT_PREFIX = 'AEV-EVAL-';   // events written by POST /api/ato/evaluate (Task 10); the reviewer skips them
// Final fix m1/m2 (ruling m4 / F5): shared values and helpers defined once here (no config loads), imported elsewhere.
/** The action outcomes of an ATO action record. */
export const OUTCOMES = Object.freeze(['would_have', 'flagged', 'case_opened', 'applied']);
/** The case type of executor cases (admin-gated in the case queue). */
export const ACCOUNT_SECURITY_CASE_TYPE = 'account_security';
/** A reviewer verdict / agent decision action code (upper case, as the agent's decision actions are). */
export const VERDICT_CODE_RE = /^[A-Z_]{1,20}$/;
/** Freezes an object graph in place (loaded configs). */
export const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
