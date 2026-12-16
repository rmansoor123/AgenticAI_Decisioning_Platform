// backend/agents/core/payment-risk/vocabulary.js — the checkout, issuer and 3-D Secure vocabulary (defined once, F5).
// Response codes follow the common two-character authorisation codes; in this repository they come from the issuer
// SIMULATOR only (no network connects to a processor).
export const ISSUER_DECISIONS = Object.freeze(['approved', 'declined', 'not_authorized']);   // not_authorized: 3-D Secure failed or abandoned, no authorisation sent
export const APPROVAL_CODE = '00';
export const DECLINE_CODES = Object.freeze(['05', '14', '41', '43', '51', '54', '59', '65', 'N7']);
/** Codes that say something about the card or its holder (invalid, lost, stolen, expired, suspected fraud, CVV), as
 *  opposed to funds / generic declines (05, 51, 65). The velocity-of-declines features count only these. */
export const FRAUD_DECLINE_CODES = Object.freeze(['14', '41', '43', '54', '59', 'N7']);
export const THREE_DS_OUTCOMES = Object.freeze(['not_attempted', 'frictionless', 'challenge_passed', 'challenge_failed', 'abandoned']);
export const FAILED_THREE_DS = Object.freeze(['challenge_failed', 'abandoned']);
/** Liability shifts to the issuer when the cardholder was authenticated (simplified network rule, simulated). */
export const LIABILITY_SHIFT_OUTCOMES = Object.freeze(['frictionless', 'challenge_passed']);
export const RESALE_CLASSES = Object.freeze(['low', 'medium', 'high', 'digital']);
export const CARD_TYPES = Object.freeze(['credit', 'debit', 'prepaid']);
export const NETWORK_TYPES = Object.freeze(['residential', 'mobile', 'vpn', 'hosting', 'tor']);
export const CHANNELS = Object.freeze(['web', 'app']);
export const CURRENCY = 'USD';
export const MAX_AMOUNT = 50000;
