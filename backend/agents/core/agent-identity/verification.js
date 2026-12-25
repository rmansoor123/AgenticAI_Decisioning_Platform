// backend/agents/core/agent-identity/verification.js
/** One agent checkout as a verification (plan K2 rulings 8, 12): the trust verdict's codes mapped to a result, a mandate check,
 *  the mandate's headroom and the operator's standing, plus the hijack signals and their level. Pure: codes in, codes out. A
 *  verdict that its own codes do not support is a programming error (thrown), never a pass. */
import { trustResultOf, normalizeCodes } from './reason-codes.js';

export const VERIFICATION_VERSION = 'kya-verify-v1';
/** The refusals that are about the mandate: the purchase is outside what the principal signed for. */
export const MANDATE_CODES = Object.freeze([
  'mandate_invalid', 'mandate_not_found', 'mandate_revoked', 'mandate_expired', 'mandate_not_yet_valid',
  'mandate_agent_mismatch', 'currency_mismatch', 'over_per_purchase_cap', 'cumulative_cap_exceeded', 'counterparty_out_of_scope',
  'category_out_of_scope', 'idempotency_conflict', 'reservations_full', 'credential_revoked'
]);
export const STANDINGS = Object.freeze(['active', 'restricted', 'not_active', 'unknown']);
const STANDING_OF = new Map([['active', 'active'], ['restricted', 'restricted'], ['pending', 'not_active'], ['suspended', 'not_active']]);
const RESERVED = ['reservation_ok', 'reservation_existing'];
const fault = (code) => Object.assign(new Error(code), { code });
const isText = (v) => typeof v === 'string' && v !== '';

/** The unspent share of the cumulative cap, 0-1; null when either number is unreadable. */
function headroomOf(spentCents, cumulativeCapCents) {
  if (!Number.isFinite(spentCents) || !Number.isFinite(cumulativeCapCents) || cumulativeCapCents <= 0) return null;
  return Number(Math.min(1, Math.max(0, (cumulativeCapCents - spentCents) / cumulativeCapCents)).toFixed(4));
}

export function verificationOf({ verdict, codes, operatorStatus, spentCents, cumulativeCapCents }) {
  const result = trustResultOf(codes);
  if (result !== verdict) throw fault('verdict_mismatch');
  const reserved = codes.some(c => RESERVED.includes(c));
  if (result === 'verified' && !reserved) throw fault('verdict_incomplete');
  const mandateCheck = codes.some(c => MANDATE_CODES.includes(c)) ? 'out_of_scope' : result === 'verified' ? 'in_scope' : 'not_checked';
  return {
    version: VERIFICATION_VERSION, result, codes: normalizeCodes(codes), mandateCheck,
    headroom: mandateCheck === 'in_scope' ? headroomOf(spentCents, cumulativeCapCents) : null,
    operatorStanding: STANDING_OF.get(operatorStatus) ?? 'unknown'
  };
}

/** What the purchase says against the agent's own registration. A gift can be of any category; an agent registered to track
 *  prices is not expected to buy (information only). Unreadable input says nothing. */
export function intentCodes(input) {
  const { purpose, categories, category } = input ?? {};
  if (!isText(purpose) || !isText(category) || !Array.isArray(categories) || !categories.every(isText)) return [];
  const codes = [];
  if (purpose !== 'gift_shopping' && !categories.includes(category)) codes.push('category_outside_agent');
  if (purpose === 'price_tracking') codes.push('purpose_no_purchase');
  return codes;
}

export const HIJACK_SIGNALS = Object.freeze(['page_injection', 'page_counterparty_match', 'category_outside_agent', 'purpose_no_purchase']);
/** 0 none (or information only), 1 intent only, 2 an injected page, 3 an injected page plus another signal, or a purchase from
 *  the counterparty of a flagged page. */
export function hijackLevel(signals) {
  if (!Array.isArray(signals) || signals.some(s => !HIJACK_SIGNALS.includes(s))) throw fault('hijack_signal_unknown');
  const has = (s) => signals.includes(s);
  if (has('page_counterparty_match')) return 3;
  if (has('page_injection')) return has('category_outside_agent') ? 3 : 2;
  return has('category_outside_agent') ? 1 : 0;
}
