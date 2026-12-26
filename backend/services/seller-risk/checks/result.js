// backend/services/seller-risk/checks/result.js — the result of one outside check on a seller (plan S1 Task 1): confirmed,
// contradicted or unknown, with a reason and what it rests on. The constructor refuses every combination that the spec does not
// name, so a format, a claim or nothing at all can never confirm. Facts hold flags, codes and small numbers only: no name, no raw
// answer, and never more than 4 digits, so no document, bank or tax number fits in.
import { isIsoTs } from '../../../agents/core/account-security/fields.js';

export const CHECKS = Object.freeze(['identity', 'business', 'address', 'sanctions', 'fraud_lists', 'bank', 'credit', 'email', 'ip']);
export const OUTCOMES = Object.freeze(['confirmed', 'contradicted', 'unknown']);
export const BASES = Object.freeze(['provider', 'public_list', 'format', 'platform_record', 'claim', 'none']);
export const CONFIRMING_BASES = Object.freeze(['provider', 'public_list', 'platform_record']);
export const REASONS = Object.freeze({
  confirmed: Object.freeze(['verified', 'registered', 'address_exists', 'not_listed', 'deliverable', 'no_anonymous_network']),
  contradicted: Object.freeze(['malformed', 'mismatch', 'not_verified', 'register_inactive', 'list_match', 'disposable', 'undeliverable', 'suspicious', 'anonymous_network', 'hosting_network', 'abuse_reports']),
  unknown: Object.freeze(['not_configured', 'unavailable', 'format_only', 'claim_only', 'not_provided', 'not_supported', 'simulated_source']),
});

/** The one basis that an unknown may have: a format or a claim was seen, otherwise it rests on nothing. */
const UNKNOWN_BASIS = { format_only: 'format', claim_only: 'claim' };
/** What must be stated before these checks confirm: a verified account says nothing about its owner, an empty list nothing about a name. */
const NEEDED_FACTS = { bank: ['ownershipMatch'], sanctions: ['listLoaded', 'personScreened'] };
const FIELDS = ['check', 'outcome', 'reason', 'basis', 'source', 'simulated', 'checkedAt', 'facts'];

const fewDigits = (s) => s.replace(/\D/g, '').length <= 4;
const isCode = (v) => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(v) && fewDigits(v);
const isFactName = (k) => /^[a-z][A-Za-z0-9]{0,39}$/.test(k) && fewDigits(k);
const isFact = (v) => v === null || typeof v === 'boolean' || isCode(v)
  || (typeof v === 'number' && v >= 0 && v <= 9999 && Math.round(v * 1000) / 1000 === v);

function basisFits(outcome, basis, reason) {
  if (outcome === 'unknown') return basis === (UNKNOWN_BASIS[reason] ?? 'none');
  if (reason === 'malformed') return basis === 'format';
  return CONFIRMING_BASES.includes(basis);
}

// the message names the field, never its value
const refuse = (field) => { throw Object.assign(new Error(`check_result_invalid: ${field}`), { code: 'check_result_invalid' }); };

export function checkResult(input = {}) {
  const { check, outcome, reason, basis, source = refuse('source'), simulated, checkedAt, facts, ...rest } = input;
  if (Object.keys(rest).length > 0) refuse('fields');
  if (!CHECKS.includes(check)) refuse('check');
  if (!OUTCOMES.includes(outcome)) refuse('outcome');
  if (!REASONS[outcome].includes(reason)) refuse('reason');
  if (!BASES.includes(basis) || !basisFits(outcome, basis, reason)) refuse('basis');
  if (source !== null && !isCode(source)) refuse('source');
  if (typeof simulated !== 'boolean' || (reason === 'simulated_source' && !simulated)) refuse('simulated');
  if (checkedAt === null ? outcome === 'confirmed' : !isIsoTs(checkedAt)) refuse('checkedAt');
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) refuse('facts');
  const kept = { ...facts };
  if (!Object.entries(kept).every(([k, v]) => isFactName(k) && isFact(v))) refuse('facts');
  if (outcome === 'confirmed' && !(NEEDED_FACTS[check] ?? []).every(k => kept[k] === true)) refuse('facts');
  const values = { check, outcome, reason, basis, source, simulated, checkedAt, facts: Object.freeze(kept) };
  return Object.freeze(Object.fromEntries(FIELDS.map(k => [k, values[k]])));
}

export const unknownResult = (check, reason, { source = null, checkedAt = null, facts = {}, simulated = reason === 'simulated_source' } = {}) =>
  checkResult({ check, outcome: 'unknown', reason, basis: UNKNOWN_BASIS[reason] ?? 'none', source, simulated, checkedAt, facts });
