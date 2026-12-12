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
