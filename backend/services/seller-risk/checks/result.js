// backend/services/seller-risk/checks/result.js — the result of one outside check on a seller (plan S1 Task 1): confirmed,
// contradicted or unknown, with a reason and what it rests on. The constructor refuses every combination that the spec does not
// name, so a format, a claim or nothing at all can never confirm. Facts hold flags, reason codes and small numbers only: no name, no raw
// answer, and never more than 4 digits, so no document, bank or tax number fits in.
import { isIsoTs } from '../../../agents/core/account-security/fields.js';

export const CHECKS = Object.freeze(['identity', 'business', 'address', 'sanctions', 'fraud_lists', 'bank', 'credit', 'email', 'ip']);
export const OUTCOMES = Object.freeze(['confirmed', 'contradicted', 'unknown']);
export const BASES = Object.freeze(['provider', 'public_list', 'format', 'platform_record', 'claim', 'none']);
export const CONFIRMING_BASES = Object.freeze(['provider', 'public_list', 'platform_record']);

/** What each check can find; "malformed" rests on a format, the others on an answer. */
const FINDINGS = {
  identity: { confirmed: ['verified'], contradicted: ['malformed', 'mismatch', 'not_verified'] },
  business: { confirmed: ['registered'], contradicted: ['mismatch', 'not_verified', 'register_inactive'] },
  address: { confirmed: ['address_exists'], contradicted: ['mismatch', 'not_verified'] },
  sanctions: { confirmed: ['not_listed'], contradicted: ['list_match'] },
  fraud_lists: { confirmed: ['not_listed'], contradicted: ['list_match'] },
  bank: { confirmed: ['verified'], contradicted: ['malformed', 'mismatch', 'not_verified'] },
  credit: { confirmed: ['verified'], contradicted: ['mismatch', 'not_verified'] },
  email: { confirmed: ['deliverable'], contradicted: ['malformed', 'disposable', 'undeliverable', 'suspicious'] },
  ip: { confirmed: ['no_anonymous_network'], contradicted: ['anonymous_network', 'hosting_network', 'abuse_reports'] },
};
const UNKNOWN = ['not_configured', 'unavailable', 'format_only', 'claim_only', 'not_provided', 'not_supported', 'simulated_source', 'weak_match', 'not_answered', 'not_run'];
/** Unknown reasons that only some checks can have. */
const UNKNOWN_ONLY = { weak_match: ['sanctions', 'fraud_lists'], format_only: ['identity', 'business', 'bank', 'email'] };

const all = (outcome) => Object.freeze([...new Set(CHECKS.flatMap(c => FINDINGS[c][outcome]))]);
export const REASONS = Object.freeze({ confirmed: all('confirmed'), contradicted: all('contradicted'), unknown: Object.freeze(UNKNOWN) });
/** The reasons that a check may give for an outcome. */
export const reasonsOf = (check, outcome) => (outcome === 'unknown' ? UNKNOWN.filter(r => !UNKNOWN_ONLY[r] || UNKNOWN_ONLY[r].includes(check)) : [...FINDINGS[check][outcome]]);

/** Sources of the present tools that asked nobody. */
export const NOT_A_PROVIDER = Object.freeze(['simulation', 'pre-qualified', 'format-validation', 'aba-checksum', 'deterministic-model', 'internal', 'none']);
/** The simulated provider of the seller simulator: the only simulated source that may find something. */
export const SIMULATOR_SOURCE = 'seller-simulator';

/** The one basis that an unknown may have: a format or a claim was seen, otherwise it rests on nothing. */
const UNKNOWN_BASIS = { format_only: 'format', claim_only: 'claim' };
/** What must be stated before these checks confirm: a verified account says nothing about its owner, an empty list nothing about a name,
 *  a register entry nothing about whether the business still exists. */
const NEEDED_FACTS = { bank: ['ownershipMatch'], sanctions: ['listLoaded', 'personScreened'], business: ['statusKnown'] };
const FIELDS = ['check', 'outcome', 'reason', 'basis', 'source', 'simulated', 'checkedAt', 'facts'];

const fewDigits = (s) => s.replace(/\D/g, '').length <= 4;
const isCode = (v) => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(v) && fewDigits(v);
const isFactName = (k) => /^[a-z][A-Za-z0-9]{0,39}$/.test(k) && fewDigits(k);
const FACT_CODES = new Set(Object.values(REASONS).flat());
const isFact = (v) => v === null || typeof v === 'boolean' || FACT_CODES.has(v)
  || (typeof v === 'number' && v >= 0 && v <= 9999 && fewDigits(String(v)) && Math.round(v * 1000) / 1000 === v);

function basisFits(outcome, basis, reason) {
  if (outcome === 'unknown') return basis === (UNKNOWN_BASIS[reason] ?? 'none');
  if (reason === 'malformed') return basis === 'format';
  return CONFIRMING_BASES.includes(basis);
}

/** Who asked nobody can neither confirm nor contradict by an answer; the simulator always says what it is. */
function sourceFits(outcome, basis, source, simulated) {
  if (source === SIMULATOR_SOURCE && !simulated) return false;
  if (outcome === 'unknown' || basis === 'format') return true;
  return source !== null && !NOT_A_PROVIDER.includes(source) && (!simulated || source === SIMULATOR_SOURCE);
}

// the message names the field, never its value
const refuse = (field) => { throw Object.assign(new Error(`check_result_invalid: ${field}`), { code: 'check_result_invalid' }); };

/** Everything read once; null for an input that cannot be read. */
function readInput(input) {
  try {
    const { facts, ...fields } = input;
    return { ...fields, facts: facts !== null && typeof facts === 'object' && !Array.isArray(facts) ? { ...facts } : null };
  } catch { return null; }
}

export function checkResult(input) {
  const { check, outcome, reason, basis, source, simulated, checkedAt, facts, ...rest } = readInput(input) ?? refuse('fields');
  if (Reflect.ownKeys(rest).length > 0) refuse('fields');
  if (!CHECKS.includes(check)) refuse('check');
  if (!OUTCOMES.includes(outcome)) refuse('outcome');
  if (!reasonsOf(check, outcome).includes(reason)) refuse('reason');
  if (!BASES.includes(basis) || !basisFits(outcome, basis, reason)) refuse('basis');
  if (source !== null && !isCode(source)) refuse('source');
  if (typeof simulated !== 'boolean' || (reason === 'simulated_source' && !simulated)) refuse('simulated');
  if (!sourceFits(outcome, basis, source, simulated)) refuse('source');
  if (checkedAt === null ? outcome === 'confirmed' : !isIsoTs(checkedAt)) refuse('checkedAt');
  if (facts === null || !Reflect.ownKeys(facts).every(k => typeof k === 'string' && isFactName(k) && isFact(facts[k]))) refuse('facts');
  if (outcome === 'confirmed' && !(NEEDED_FACTS[check] ?? []).every(k => facts[k] === true)) refuse('facts');
  const values = { check, outcome, reason, basis, source, simulated, checkedAt, facts: Object.freeze(facts) };
  return Object.freeze(Object.fromEntries(FIELDS.map(k => [k, values[k]])));
}

export const unknownResult = (check, reason, { source = null, checkedAt = null, facts = {}, simulated = reason === 'simulated_source' } = {}) =>
  checkResult({ check, outcome: 'unknown', reason, basis: UNKNOWN_BASIS[reason] ?? 'none', source, simulated, checkedAt, facts });
