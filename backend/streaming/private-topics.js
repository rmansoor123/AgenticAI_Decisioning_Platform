// backend/streaming/private-topics.js
/** Topics whose payloads carry identity data: ATO auth events (IPs, geo, user agents) and the Payments checkout / issuer /
 *  dispute topics (raw IPs, device fingerprints, keyed card and address hashes). Both streaming engines create them but
 *  never bridge them to the WebSocket event bus, which the gateway forwards to every connected client.
 *  Single source of truth: services/ato/constants.js and services/payments/constants.js derive their topics from here,
 *  so a rename moves the producer/consumer and the privacy guard together. payments.disputes is registered in P1 (unused
 *  until P3) so that a P3 producer can never publish it unguarded (plan P1 ruling 6), and the KYA request / registry topics
 *  (ids and codes; private by rule, R8). */
export const AUTH_EVENTS_TOPIC = 'auth.events';
export const PAYMENTS_CHECKOUT_TOPIC = 'payments.checkout';
export const PAYMENTS_ISSUER_TOPIC = 'payments.issuer';
export const PAYMENTS_DISPUTES_TOPIC = 'payments.disputes';
/** Know Your Agent K1 (plan K1 R8, ruling 16): signed-request outcomes and registry lifecycle events (ids and codes only). */
export const KYA_REQUESTS_TOPIC = 'kya.requests';
export const KYA_REGISTRY_TOPIC = 'kya.registry';
export const PRIVATE_TOPICS = Object.freeze([AUTH_EVENTS_TOPIC, PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC, PAYMENTS_DISPUTES_TOPIC, KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC]);
export const isPrivateTopic = (name) => PRIVATE_TOPICS.includes(name);
