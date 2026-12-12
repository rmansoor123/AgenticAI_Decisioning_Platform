// backend/streaming/private-topics.js
/** Topics whose payloads carry identity data (ATO auth events: IPs, geo, user agents). Both streaming engines create
 *  them but never bridge them to the WebSocket event bus, which the gateway forwards to every connected client.
 *  Single source of truth: services/ato/constants.js derives AUTH_TOPIC from AUTH_EVENTS_TOPIC, so a rename here moves
 *  the ATO producer/consumer and the privacy guard together. */
export const AUTH_EVENTS_TOPIC = 'auth.events';
export const PRIVATE_TOPICS = Object.freeze([AUTH_EVENTS_TOPIC]);
export const isPrivateTopic = (name) => PRIVATE_TOPICS.includes(name);
