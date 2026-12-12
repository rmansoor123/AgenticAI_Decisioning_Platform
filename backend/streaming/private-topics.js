// backend/streaming/private-topics.js
/** Topics whose payloads carry identity data (ATO auth events: IPs, geo, user agents). Both streaming engines create
 *  them but never bridge them to the WebSocket event bus, which the gateway forwards to every connected client. */
export const PRIVATE_TOPICS = Object.freeze(['auth.events']);
export const isPrivateTopic = (name) => PRIVATE_TOPICS.includes(name);
