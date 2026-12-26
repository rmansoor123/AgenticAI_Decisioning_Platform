// backend/services/buyer-risk/facts/index.js — facts about buyers and returns (spec 2026-12-26-buyer-risk-design.md, B2). Read only: no
// decision, no score, no route, no agent tool. "unknown" and "unavailable" never mean "none" and never "good".
export { buyerFacts, BUYER_FACT_CODES } from './buyer-facts.js';
export { returnFacts, RETURN_FACT_CODES } from './return-facts.js';
