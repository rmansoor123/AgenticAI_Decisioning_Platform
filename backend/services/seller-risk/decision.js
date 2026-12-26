// backend/services/seller-risk/decision.js — the honest onboarding decision (plan S1 Task 2). Pure and versioned: it sees only the
// check results and whether the seller is a company, so country, name and language cannot enter. It approves or asks a person;
// one check is no proof, so it never rejects. Unknown never confirms and is listed as missing. v2 (plan S2) adds the link to a blocked seller.
import { CHECKS, checkResult } from './checks/result.js';

export const VERSION = 'seller-honest-v1';
const REQUIRED = ['identity', 'business', 'sanctions', 'bank'];
/** A contradiction of these, or an answer that cannot be read, asks a person although the check is not required. */
const ALWAYS_BLOCKING = ['fraud_lists'];
/** Of two results for one check the higher one counts. */
const RANK = { confirmed: 0, unknown: 1, contradicted: 2 };

const attempt = (read, otherwise) => { try { return read(); } catch { return otherwise; } };

/** The result as checkResult makes it, or null. It must be frozen, own all its fields as plain values (an accessor has no value,
 *  which the constructor refuses) and pass the constructor. */
function genuine(item) {
  return attempt(() => {
    if (!Object.isFrozen(item) || !Object.isFrozen(item.facts)) return null;
    const fields = Object.entries(Object.getOwnPropertyDescriptors(item));
    return checkResult(Object.fromEntries(fields.map(([k, d]) => [k, d.value])));
  }, null);
}

/** What one item of the list counts as; null when it does not even name a check. */
function reading(item) {
  const result = genuine(item);
  if (!result) {
    const check = attempt(() => item.check, null);
    // a stored copy still says that it was simulated
    return CHECKS.includes(check) ? { check, outcome: 'unknown', reason: 'invalid_result', simulated: attempt(() => item.simulated === true, false) } : null;
  }
  const { check, outcome, reason, simulated, facts } = result;
  // a register entry whose status is not known says nothing about whether the business still exists
  if (check === 'business' && outcome === 'confirmed' && facts.statusKnown !== true) return { check, outcome: 'unknown', reason: 'status_unknown', simulated };
  return { check, outcome, reason, simulated };
}

const isIndex = (key) => String(key >>> 0) === key;
/** Of two equally bad results: an unreadable one must not be hidden, else the first code. */
const firstReason = (a, b) => ([a, b].includes('invalid_result') ? 'invalid_result' : [a, b].sort()[0]);

/** One entry per check, the worse result first; the order of the list does not matter. A list that cannot be read counts as empty. */
function counting(checks) {
  const keys = attempt(() => (Array.isArray(checks) ? Object.keys(checks).filter(isIndex) : []), []);
  const byCheck = new Map();
  for (const key of keys) {
    const next = attempt(() => reading(checks[key]), null);
    if (!next) continue;
    const held = byCheck.get(next.check);
    if (!held || RANK[next.outcome] > RANK[held.outcome]) byCheck.set(next.check, next);
    else if (RANK[next.outcome] === RANK[held.outcome]) {
      byCheck.set(next.check, { ...held, reason: firstReason(held.reason, next.reason), simulated: held.simulated || next.simulated });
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
  missing.push(...found.filter(r => ALWAYS_BLOCKING.includes(r.check) && r.reason === 'invalid_result').map(entry));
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

export const VERSION_2 = 'seller-honest-v2';
/** What v2 takes of the link assessment, as it is stored with the decision. */
export const LINK_ANSWERS = Object.freeze(['linked_to_blocked', 'near_blocked', 'none', 'unavailable', 'off']);

/** The first decisions with links did not say yet whether every seller had been read; they are read as they were made. */
export const LINKS_BEFORE = Object.freeze({ notCompared: false, missing: false, at: null });

/** What is not said to be complete counts as incomplete. */
const answer = ({ blocked, groupPartial, notCompared, missing, at }) => Object.freeze({
  blocked: LINK_ANSWERS.includes(blocked) ? blocked : 'unavailable', groupPartial: groupPartial !== false, notCompared: notCompared !== false, missing: missing !== false,
  at: typeof at === 'string' ? at : null,
});

/**
 * The answer holds for the moment `at` when the links were read. The decision keeps it as it was: when the links are read again later (a
 * change of the seller, the backfill), the stored decision is not made again. The newer `linkAssessment` of the seller has a time of its
 * own, and that is the one the page shows.
 * @returns {{ blocked: string, groupPartial: boolean, notCompared: boolean, missing: boolean, at: string|null }} of a link assessment; anything
 *   that cannot be read is 'unavailable'. notCompared: some sellers were never read; missing: some with the same details are gone.
 */
export function linkAnswerOf(assessment) {
  return attempt(() => {
    const { status, blocked, groupPartial, notCompared, notComparedMore, missing, at } = assessment;
    return answer({
      blocked: status === 'off' ? 'off' : status !== 'done' ? 'unavailable' : blocked === null ? 'none' : blocked,
      groupPartial, notCompared: !(notCompared === 0 && notComparedMore === false), missing: missing !== 0, at,
    });
  }, answer({}));
}

/**
 * v1, plus: a link to a blocked seller asks a person, and never rejects. What is only near, was not found out or was not read completely is
 * a note and changes nothing. v1 stays for the rows and reports made with it.
 * @param {{ checks?: object[], isCompany?: boolean, links?: object }} input links: of linkAnswerOf
 */
export function honestDecisionV2(input) {
  const first = honestDecision(input);
  const links = attempt(() => answer(input.links), answer({}));
  const { blocked } = links;
  const linked = blocked === 'linked_to_blocked';
  const codes = [];
  if (blocked !== 'none' && !linked) codes.push(blocked);
  // with 'off' and 'unavailable' that is said already
  if (!['off', 'unavailable'].includes(blocked)) {
    if (links.notCompared) codes.push('not_all_compared');
    if (links.groupPartial) codes.push('group_partial');
    if (links.missing) codes.push('sellers_missing');
  }
  return Object.freeze({
    ...first, version: VERSION_2, action: linked ? 'REVIEW' : first.action,
    reasons: Object.freeze([...first.reasons, ...(linked ? [blocked] : [])].sort()),
    notes: Object.freeze([...first.notes, ...codes.map(reason => entry({ check: 'links', reason }))]),
    links,
  });
}

const NAMES = { identity: 'identity', business: 'business', address: 'address', sanctions: 'sanctions list', fraud_lists: 'fraud list', bank: 'bank account', credit: 'credit', email: 'e-mail', ip: 'internet connection' };
/** What a check did, for every reason of a check result and of this module; it follows "The … check". */
export const REASON_TEXTS = Object.freeze({
  verified: 'could verify the details',
  registered: 'found the business in a register',
  address_exists: 'found that the address exists',
  not_listed: 'found no match on the list',
  deliverable: 'found that e-mail can be delivered',
  no_anonymous_network: 'found no sign that the connection hides its origin',
  malformed: 'found details that are not written correctly',
  mismatch: 'found details that do not match',
  not_verified: 'could not verify the details',
  register_inactive: 'found that the business is no longer active',
  list_match: 'found a possible match on a list',
  disposable: 'found a throwaway e-mail address',
  undeliverable: 'found that e-mail cannot be delivered',
  suspicious: 'found something that looks unusual',
  anonymous_network: 'found that the connection goes through a service that hides its origin',
  hosting_network: 'found a connection from a data centre',
  abuse_reports: 'found that the internet address has been reported for misuse',
  not_run: 'has not been run',
  not_configured: 'is not set up',
  unavailable: 'could not be completed',
  format_only: 'only looked at how the number is written',
  claim_only: 'rests only on what was stated by the seller',
  not_provided: 'lacks information from the seller',
  not_supported: 'cannot handle this case',
  simulated_source: 'gave only made-up test data',
  weak_match: 'found only a faint similarity, which is common for ordinary names',
  not_answered: 'got no answer to the question that matters',
  status_unknown: 'found an entry but not whether it is still active',
  invalid_result: 'gave an answer that cannot be read',
});
/** A list match says where the seller was found and that it is no proof. */
const LIST_MATCH = {
  sanctions: 'The sanctions list screening found a possible match; this is not proof, a person must check it.',
  fraud_lists: "The seller's e-mail address is on a list of reported addresses; this is not proof, a person must check it.",
};

const LINKED = 'The seller shares a tax id, bank account, document or register number with a seller who was blocked; this is not proof, a person must check it. It holds for the time when the links were read.';
/** The notes of v2 about links; they stand outside REASON_TEXTS because no check result has them. */
export const LINK_NOTES = Object.freeze({
  near_blocked: 'a seller who was blocked is near, over shared contact details, another seller or a detail that many share; families, accountants and shared offices have that too, and it holds for the time when the links were read',
  unavailable: 'whether the seller is linked to a blocked seller could not be found out',
  off: 'the comparison with other sellers is not set up',
  group_partial: 'the wider circle of linked sellers could not be read completely',
  not_all_compared: 'some sellers had not been read for comparison yet, so a link to them could not be seen',
  sellers_missing: 'some sellers with the same details are no longer stored and could not be looked at',
});

function whyReview(code, contradicted) {
  if (code === 'linked_to_blocked') return LINKED;
  if (code === 'required_check_missing') return 'Not every needed check could confirm the seller.';
  const { check, reason } = contradicted.find(e => `${e.check}_contradicted` === code);
  if (reason === 'list_match' && LIST_MATCH[check]) return LIST_MATCH[check];
  return `The ${NAMES[check]} check ${REASON_TEXTS[reason]}, so a person needs to look at it.`;
}

/** Short plain sentences: one for every reason, then every missing check, then every note. Also reads a stored copy. */
export function describeDecision({ reasons, missing, contradicted, notes }) {
  return [
    ...reasons.map(code => whyReview(code, contradicted)),
    ...missing.map(({ check, reason }) => `The ${NAMES[check]} check ${REASON_TEXTS[reason]}.`),
    ...notes.map(({ check, reason }) => check === 'links' ? `Noted, not decisive: ${LINK_NOTES[reason]}.` : `Noted, not decisive: the ${NAMES[check]} check ${REASON_TEXTS[reason]}.`),
  ];
}
