// backend/services/seller-risk/decision.js — the honest onboarding decision (plan S1 Task 2). Pure and versioned: it sees only the
// check results and whether the seller is a company, so country, name and language cannot enter. It approves or asks a person;
// one check is no proof, so it never rejects. Unknown never confirms and is listed as missing.
import { CHECKS, checkResult } from './checks/result.js';

export const VERSION = 'seller-honest-v1';
const REQUIRED = ['identity', 'business', 'sanctions', 'bank'];
/** A contradiction of these always asks a person, like that of a required check. All others are only noted. */
const ALWAYS_BLOCKING = ['fraud_lists'];
/** Of two results for one check the higher one counts. */
const RANK = { confirmed: 0, unknown: 1, contradicted: 2 };

const attempt = (read, otherwise) => { try { return read(); } catch { return otherwise; } };

/** The result as checkResult makes it, or null. It must be frozen, own all its fields as plain values and pass the constructor. */
function genuine(item) {
  return attempt(() => {
    if (!Object.isFrozen(item) || !Object.isFrozen(item.facts)) return null;
    const fields = Object.entries(Object.getOwnPropertyDescriptors(item));
    if (!fields.every(([, d]) => 'value' in d)) return null;
    return checkResult(Object.fromEntries(fields.map(([k, d]) => [k, d.value])));
  }, null);
}

/** What one item of the list counts as; null when it does not even name a check. */
function reading(item) {
  const result = genuine(item);
  if (!result) {
    const check = attempt(() => item.check, null);
    return CHECKS.includes(check) ? { check, outcome: 'unknown', reason: 'invalid_result', simulated: false } : null;
  }
  const { check, outcome, reason, simulated, facts } = result;
  // a register entry whose status is not known says nothing about whether the business still exists
  if (check === 'business' && outcome === 'confirmed' && facts.statusKnown !== true) return { check, outcome: 'unknown', reason: 'status_unknown', simulated };
  return { check, outcome, reason, simulated };
}

/** One entry per check, the worse result first; the order of the list does not matter. A list that cannot be read counts as empty. */
function counting(checks) {
  const keys = attempt(() => (Array.isArray(checks) ? Object.keys(checks) : []), []);
  const byCheck = new Map();
  for (const key of keys) {
    const next = attempt(() => reading(checks[key]), null);
    if (!next) continue;
    const held = byCheck.get(next.check);
    if (!held || RANK[next.outcome] > RANK[held.outcome]) byCheck.set(next.check, next);
    else if (RANK[next.outcome] === RANK[held.outcome]) {
      byCheck.set(next.check, { ...held, reason: next.reason < held.reason ? next.reason : held.reason, simulated: held.simulated || next.simulated });
    }
  }
  return byCheck;
}

const entry = ({ check, reason }) => Object.freeze({ check, reason });

/**
 * @param {{ checks?: object[], isCompany?: boolean }} input checks: results of checkResult; isCompany: only false drops the
 *   business check.
 */
export function honestDecision(input) {
  const byCheck = counting(attempt(() => input.checks, null));
  const required = REQUIRED.filter(c => c !== 'business' || attempt(() => input.isCompany, undefined) !== false);
  const found = CHECKS.filter(c => byCheck.has(c)).map(c => byCheck.get(c));
  const blocks = (c) => required.includes(c) || ALWAYS_BLOCKING.includes(c);

  const missing = required.map(c => byCheck.get(c) ?? { check: c, outcome: 'unknown', reason: 'not_run' }).filter(r => r.outcome === 'unknown').map(entry);
  const against = found.filter(r => r.outcome === 'contradicted');
  const contradicted = against.filter(r => blocks(r.check)).map(entry);
  const notes = against.filter(r => !blocks(r.check)).map(entry);
  const reasons = contradicted.map(e => `${e.check}_contradicted`);
  if (missing.length > 0) reasons.push('required_check_missing');

  return Object.freeze({
    version: VERSION,
    action: reasons.length === 0 ? 'APPROVE' : 'REVIEW',
    reasons: Object.freeze(reasons.sort()),
    missing: Object.freeze(missing),
    contradicted: Object.freeze(contradicted),
    notes: Object.freeze(notes),
    required: Object.freeze(required),
    simulated: found.some(r => r.simulated),
  });
}

const NAMES = { identity: 'identity', business: 'business', address: 'address', sanctions: 'sanctions list', fraud_lists: 'fraud list', bank: 'bank account', credit: 'credit', email: 'e-mail', ip: 'internet connection' };
const WHY_REVIEW = {
  identity_contradicted: 'The identity details do not hold up, so a person needs to look at them.',
  business_contradicted: 'The business details do not hold up, so a person needs to look at them.',
  sanctions_contradicted: 'The sanctions list screening found a possible match; this is not proof, a person must check it.',
  bank_contradicted: 'The bank account details do not hold up, so a person needs to look at them.',
  fraud_lists_contradicted: 'The seller may be on a fraud list; this is not proof, a person must check it.',
  required_check_missing: 'Not every needed check could confirm the seller.',
};
const WHY_MISSING = {
  not_run: 'has not been run',
  not_configured: 'is not set up',
  unavailable: 'could not be completed',
  format_only: 'only looked at how the number is written',
  claim_only: 'rests only on what was stated by the sender',
  not_provided: 'lacks information from the seller',
  not_supported: 'cannot handle this case',
  simulated_source: 'gave only made-up test data',
  status_unknown: 'found an entry but not whether it is still active',
  invalid_result: 'gave an answer that cannot be read',
};
const WHAT_WAS_SEEN = {
  malformed: 'found details that are not written correctly',
  mismatch: 'found details that do not match',
  not_verified: 'could not verify the details',
  register_inactive: 'found that the business is no longer active',
  list_match: 'found a possible match on a list',
  disposable: 'found a throwaway e-mail address',
  undeliverable: 'found that mail cannot be delivered',
  suspicious: 'found something that looks unusual',
  anonymous_network: 'found that the seller hides where they connect from',
  hosting_network: 'found a connection from a data centre',
  abuse_reports: 'found reports of misuse',
};

/** Short plain sentences: one for every reason, then every missing check, then every note. Also reads a stored copy. */
export function describeDecision({ reasons, missing, notes }) {
  return [
    ...reasons.map(code => WHY_REVIEW[code]),
    ...missing.map(({ check, reason }) => `The ${NAMES[check]} check ${WHY_MISSING[reason]}.`),
    ...notes.map(({ check, reason }) => `Noted, not decisive: the ${NAMES[check]} check ${WHAT_WAS_SEEN[reason]}.`),
  ];
}
