// backend/agents/specialized/onboarding-checks.js — three rules of the onboarding agent: a check is about this seller, whatever the language
// model wrote into its plan; a sanctions screening is clear only when a person was screened and every name could be compared with a list; and
// nobody is approved without that screening, an identity check and a bank check.
import { isBlank, isReference, isSoleTrader, nameKey, namesPerson, PLACEHOLDER_TEXTS } from '../tools/person-name.js';

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isStated = (v) => isText(v) || Number.isFinite(v);

/** Parameter of a tool -> the seller fields that hold it, the first stated one counts, or a function of the seller. The forms and the tools
 *  name some differently. */
const same = (...names) => Object.fromEntries(names.map(n => [n, [n]]));
/** Every field in which the forms name a person: two, and the scanned document. */
function namedPersons(seller) {
  const { firstName, lastName } = seller.idVerification?.extractedData ?? {};
  const parts = [firstName, lastName].filter(v => !isBlank(v));
  // a part that is no text stays visible as such, else "[object Object]" would be a name
  return { stated: [seller.name, seller.accountHolderName].filter(v => !isBlank(v)), onDocument: parts.length === 0 ? [] : [parts.every(isText) ? parts.join(' ') : parts] };
}
/** The honest assessment knows the seller by the stated name, so that of the document is never the first. */
const firstPerson = (seller) => { const { stated } = namedPersons(seller); return stated.find(isText) ?? stated[0]; };
function otherPersons(seller) {
  const { stated, onDocument } = namedPersons(seller);
  const first = firstPerson(seller);
  const rest = [...stated, ...onDocument].filter((n, i) => i !== stated.indexOf(first));
  const others = rest.filter((n, i) => nameKey(n) === null || ![first, ...rest.slice(0, i)].some(o => nameKey(o) === nameKey(n)));
  return others.length > 0 ? others : undefined;
}

const FIELDS = {
  verify_identity: same('documentType', 'documentNumber', 'country', 'applicantId', 'documentId'),
  verify_business: { ...same('businessName', 'country', 'businessCategory', 'businessAge'), registrationNumber: ['businessRegistrationNumber', 'registrationNumber'] },
  verify_address: same('address', 'country'),
  screen_watchlist: { ...same('businessName', 'country', 'dateOfBirth', 'businessType'), name: firstPerson, otherNames: otherPersons },
  check_fraud_databases: same('email', 'businessName', 'phone'),
  verify_bank_account: same('accountNumber', 'routingNumber', 'accountHolderName', 'bankName', 'country', 'accessToken', 'accountId'),
  check_financial_history: same('businessName', 'taxId', 'country', 'businessAge', 'businessCategory'),
  verify_email: same('email'),
  check_ip_reputation: same('ipAddress'),
  check_duplicates: same('email', 'phone', 'businessName', 'taxId'),
  analyze_business_category: same('businessCategory', 'country'),
  analyze_historical_patterns: same('businessCategory', 'country'),
};
const BY_ID = ['query_risk_profile', 'get_seller_features'];
/** Statements of the seller that make a tool skip its check. Passed on where the plan has them, never added, never invented, and never to the
 *  two checks that an approval needs (NEEDED). */
const CLAIMS = ['kycVerified', 'bankVerified', '_preQualified', 'idVerification'];
/** The tools call string methods on these. */
const AS_TEXT = ['accountNumber', 'routingNumber', 'documentNumber'];

/** The bank tool answers with the first four characters, so these have to be real ones: "    12345678" and "--12345678" begin with their
 *  digits. Only for the call. A reference, a masked number and one without anything else stay as they are. */
const withoutLead = (account) => (typeof account !== 'string' || isReference(account) || isMasked(account) ? account
  : account.replace(/^[\s\p{P}\p{S}\p{C}\p{Default_Ignorable_Code_Point}]+/u, '') || account);

/**
 * The planned call with the data of the seller: what the plan left out is filled, what differs is replaced, and what the seller did not
 * state is removed. A lookup of duplicates also gets the id of the seller (ownSellerId), so that it can leave out the seller's own row; an id that the
 * model wrote is dropped, because it would hide that other seller. Quarantined values are references in the input already and stay such. Other calls are returned as they are.
 * @param {object} input the input of the run, after the safety hooks: { sellerId, sellerData }
 */
export function aboutSeller(action, input) {
  const seller = input?.sellerData;
  if (action.type === 'check_duplicates') {
    const { ownSellerId: _model, ...params } = action.params ?? {};
    const id = [input?.sellerId, seller?.sellerId].find(isStated);
    action = { ...action, params: id === undefined ? params : { ...params, ownSellerId: id } };
  }
  const byId = BY_ID.includes(action.type) && isStated(input?.sellerId);
  if (!byId && !(Object.hasOwn(FIELDS, action.type) && seller !== null && typeof seller === 'object')) return action;
  const params = { ...(action.params !== null && typeof action.params === 'object' && !Array.isArray(action.params) ? action.params : {}) };
  if (byId) return { ...action, params: { ...params, sellerId: input.sellerId } };
  const set = (key, value) => { if (value === undefined) delete params[key]; else params[key] = value; };
  for (const [key, sources] of Object.entries(FIELDS[action.type])) {
    const value = typeof sources === 'function' ? sources(seller) : sources.map(s => seller[s]).find(isStated) ?? seller[key];
    set(key, AS_TEXT.includes(key) && Number.isFinite(value) ? String(value) : value);
  }
  if (action.type === 'verify_bank_account') set('accountNumber', withoutLead(params.accountNumber));
  for (const claim of CLAIMS) if (Object.hasOwn(params, claim)) set(claim, Object.hasOwn(NEEDED, action.type) ? undefined : seller[claim]);
  return { ...action, params };
}

/** The screening compares letter by letter on the main thread: a name of 50,000 characters blocks it for half a minute. */
const MAX_NAME = 200;
const personsIn = ({ name, otherNames }) => [name, ...(Array.isArray(otherNames) ? otherNames : [])].filter(n => !isBlank(n));
export const isTooLong = (params) => [params.businessName, ...personsIn(params)].some(n => typeof n === 'string' && n.length > MAX_NAME);
/** A provider answers "clear" for whatever it is sent, so it is asked only about texts, of which one at least names a person. */
export function canAskProvider(params) {
  const persons = personsIn(params);
  const isSendable = (n) => isText(n) && !isReference(n);
  return persons.every(isSendable) && (isBlank(params.businessName) || isSendable(params.businessName)) && persons.some(n => namesPerson(n, isSoleTrader(params.businessType) ? null : params.businessName));
}

const FLAGS = ['sanctionsMatch', 'pepMatch', 'watchlistMatch'];
/** A provider takes one name for each call. A match of one person counts, and without a match every call must have worked. */
export async function askAboutEach(params, ask) {
  const { otherNames: _others, ...one } = params;
  const answers = [];
  for (const name of personsIn(params)) answers.push(await ask({ ...one, name }));
  if (answers.length === 1) return answers[0];
  const worked = answers.filter(a => a?.success && a.data);
  if (worked.length < answers.length && !worked.some(a => a.data.sanctionsMatch || a.data.pepMatch)) return answers.find(a => !worked.includes(a));
  return { success: true, data: { ...worked[0].data, ...Object.fromEntries(FLAGS.map(f => [f, worked.some(a => a.data[f])])), matches: worked.flatMap(a => a.data.matches ?? []) } };
}

/** The list reports names from 0.85, where about every fifth ordinary name "matches"; from here on it is the name itself. */
const STRONG_MATCH = 0.95;
const WEAK_MATCH = 0.85;
export const NOT_SCREENED = Object.freeze({ factor: 'WATCHLIST_NOT_SCREENED', severity: 'MEDIUM', score: 20 });
/** From the worst to the least: a match of any call counts, and a call that worked makes up for one that did not. The two open ones get the
 *  20 points of the other medium factors: they say that something is not known, not that the seller is bad. */
const FACTORS = [
  Object.freeze({ factor: 'WATCHLIST_MATCH', severity: 'CRITICAL', score: 50 }),
  Object.freeze({ factor: 'WATCHLIST_POSSIBLE_MATCH', severity: 'MEDIUM', score: 20 }),
  Object.freeze({ factor: 'WATCHLIST_CLEAR', severity: 'POSITIVE', score: -10 }),
  NOT_SCREENED,
];
const [MATCH, POSSIBLE, CLEAR] = FACTORS;
/** Stored by the route for a seller whose row was BLOCKED. The own row is no duplicate, so without this nobody would hear of the block. */
export const BLOCKED_BEFORE = Object.freeze({ factor: 'BLOCKED_BEFORE', severity: 'HIGH', score: 35 });
export const EARLIER_BLOCK = Object.freeze({ by: 'earlier_block', reason: 'The seller was blocked before: a person has to lift that' });
const HOLDS = {
  [MATCH.factor]: 'The screening reports a match on a sanctions or watch list: a person has to look at it',
  [POSSIBLE.factor]: 'The name is similar to one on the sanctions list: a person has to compare them',
  [NOT_SCREENED.factor]: 'The sanctions screening did not take place or could not read the name of a person: a person has to do it',
};

function readScreening({ success, data, provenance }) {
  if (!success || !data) return NOT_SCREENED;
  if (data.source !== 'ofac-local') {
    if (data.sanctionsMatch || data.pepMatch) return MATCH;
    return data.source === 'simulation' ? NOT_SCREENED : CLEAR;   // a paid provider names no source
  }
  // the answer lists names as they were written; latinTopScore is the best score without their accents
  const latin = provenance?.latinTopScore;
  const listed = Array.isArray(data.matches) ? data.matches.map(m => m?.score) : [];
  if (data.pepMatch || latin >= STRONG_MATCH) return MATCH;
  if (data.sanctionsMatch) return listed.length > 0 && listed.every(s => Number.isFinite(s) && s < STRONG_MATCH) ? POSSIBLE : MATCH;
  if (latin >= WEAK_MATCH) return POSSIBLE;
  return provenance?.list?.size > 0 && provenance.personScreened === true && provenance.readable === true && Number.isFinite(latin) ? CLEAR : NOT_SCREENED;
}

/** One factor for all screenings of a run; null when there was none. */
export function screeningFactor(evidence) {
  const found = evidence.filter(e => e.source === 'screen_watchlist').map(readScreening);
  const factor = FACTORS.find(f => found.includes(f));
  return factor ? { ...factor } : null;
}

/** The two checks that need an answer before an approval: their factor, their name, the number they are about, and the values that an answer
 *  repeats from the call. `verdicts` and `refusal` (of a provider) are the factors of an answer; a provider that was asked by one of `ids`
 *  can refuse without the number. */
const NEEDED = {
  verify_identity: { factor: 'IDENTITY_NOT_CHECKED', name: 'the identity check', number: 'documentNumber', details: 'the document number', repeats: ['documentNumber'],
    verdicts: ['ID_FORMAT_MISMATCH', 'ID_FORMAT_VALID'], refusal: 'IDENTITY_NOT_VERIFIED', ids: ['applicantId', 'documentId'] },
  verify_bank_account: { factor: 'BANK_NOT_CHECKED', name: 'the bank account check', number: 'accountNumber', details: 'the account number', repeats: ['accountNumber', 'routingNumber', 'accountHolderName'],
    verdicts: ['BANK_ROUTING_INVALID', 'BANK_ROUTING_VALID'], refusal: 'BANK_ACCOUNT_NOT_VERIFIED', ids: ['accessToken', 'accountId'] },
};
const PLANNED = { screen_watchlist: 'Every seller is screened', verify_identity: 'No approval without an identity check', verify_bank_account: 'No approval without a bank check' };
/** The planned actions and, at the end, the required checks that are not among them. `params`: of an added call; act() fills in the seller. */
export function withRequiredChecks(actions, params = {}) {
  const missing = Object.keys(PLANNED).filter(type => !actions.some(a => a.type === type));
  return missing.length === 0 ? actions : [...actions, ...missing.map(type => ({ type, params, rationale: PLANNED[type] }))];
}

/** What can be read in a value: no spaces, signs or invisible characters. The Hangul fillers count as letters, but show nothing. */
const plainValue = (v) => String(v).normalize('NFKC').toUpperCase().replace(/[\s\p{P}\p{S}\p{C}\p{Default_Ignorable_Code_Point}]/gu, '');
/** "XXXX5678": in a number, X stands for a digit that is not shown. */
const X_MASK = /^\d*X{2,}\d*$/;
/** Whether a value in an answer can be the one of this seller; a masked one ("1234****", "****5678") is compared in what it shows at its
 *  start and end, and when it shows nothing, nobody knows whose it is. A reference in the place of the seller's value is compared with
 *  nothing, because the tool got the value itself, unless the answer repeats the reference: then it had expired, and the tool saw no value. */
function isOfSeller(repeated, stated, key) {
  if (isBlank(repeated)) return true;
  const shown = plainValue(repeated);
  const own = isBlank(stated) ? '' : plainValue(stated);
  const parts = (key !== 'accountHolderName' && X_MASK.test(shown) ? shown.replace(/X+/, '*') : String(repeated)).split(/[*•●#]+/).map(plainValue);
  const [first, last] = [parts[0], parts.at(-1)];
  const masked = parts.length > 1;
  if (masked && first + last === '') return repeated === stated && !isReference(stated);
  const equal = !isBlank(stated) && (shown === own || (masked && own.startsWith(first) && own.endsWith(last)));
  return isReference(stated) ? !equal : equal;
}
/** Statements of the seller and invented results. The weak checks without a provider (format, checksum) count: they are what is there. */
const NO_CHECK = ['pre-qualified', 'simulation'];
const answers = ({ success, data }, seller, repeats) => Boolean(success) && typeof data?.verified === 'boolean' && !NO_CHECK.includes(data.source)
  && repeats.every(key => isOfSeller(data[key], seller?.[key], key));
/** The digit after no digit: every script has its ten in a row. */
const isZero = (digit) => !/\p{Nd}/u.test(String.fromCodePoint(digit.codePointAt(0) - 1));
/**
 * Whether the seller stated a number at all: it has a digit other than zero, and is no placeholder with up to three digits behind it
 * ("N/A 1", "test123"). Whether the number is real is the question of the check, so "1234" or "test12345" is given.
 * A reference stands for a text of the seller; one that the seller typed is found by isOfSeller, because the answer repeats it.
 * Without the number there is nothing to check, so no answer counts, not even that of a provider. A routing number is not an account.
 */
function isGiven(number) {
  if (!isStated(number)) return false;
  if (isReference(number)) return true;
  const plain = plainValue(number);
  return (plain.match(/\p{Nd}/gu) ?? []).some(d => !isZero(d)) && !PLACEHOLDER_TEXTS.includes(plain.replace(/\p{Nd}{1,3}$/u, ''));
}
/** An account number that the seller typed with hidden digits ("****5678") is not complete. In a document number a * can be a real sign. */
const isMasked = (account) => isStated(account) && (/[*•●]|#{2,}/.test(account) || X_MASK.test(plainValue(account)));
/** In a document number: four X or more in a row. Fewer can be real, a series can begin with "XX" or "XXX". */
const isMaskedDocument = (number) => isStated(number) && plainValue(number).includes('XXXX');
const HIDES = { accountNumber: isMasked, documentNumber: isMaskedDocument };
/** Which of the needed numbers the seller stated. Asked before the safety hooks: behind a reference a blank looks like a number. */
export const numbersGiven = (seller) => Object.fromEntries(Object.values(NEEDED).map(({ number }) => [number, isGiven(seller?.[number]) && !HIDES[number](seller[number])]));

/**
 * The factors of a run, and one more for each needed check that no call answered about this seller. Its 20 points say that something is not
 * known. A seller who gave no number gets only these: "not verified" and "verified" would count the same gap again, or give credit for
 * nothing. The 20 stay and not the others, because the hold depends on this factor.
 * @param {object} given numbersGiven() of the seller as the run got it
 */
export function withUnchecked(factors, evidence, seller, given = numbersGiven(seller)) {
  const open = Object.entries(NEEDED).filter(([source, { number, repeats }]) => !(given[number] && evidence.some(e => e.source === source && answers(e, seller, repeats))))
    .map(([, needed]) => ({ ...needed, given: given[needed.number] }));
  const sameGap = open.filter(n => !n.given).flatMap(n => [...n.verdicts, ...(n.ids.some(id => isStated(seller?.[id])) ? [] : [n.refusal])]);
  return [...factors.filter(f => !sameGap.includes(f.factor)),
    ...open.map(({ factor, given }) => ({ factor, severity: 'MEDIUM', score: 20, ...(given ? {} : { reason: 'not_given' }) }))];
}
function uncheckedReason(factors) {
  const open = Object.values(NEEDED).flatMap(n => factors.filter(f => f.factor === n.factor).slice(0, 1).map(f => ({ ...n, given: f.reason !== 'not_given' })));
  const list = (texts) => { const all = texts.join(' and '); return `${all[0].toUpperCase()}${all.slice(1)}`; };
  const silent = open.filter(n => n.given).map(n => n.name);
  const absent = open.filter(n => !n.given).map(n => n.details);
  const reasons = [];
  if (silent.length > 0) reasons.push(`${list(silent)} gave no answer about this seller: a person has to do ${silent.length > 1 ? 'them' : 'it'}`);
  if (absent.length > 0) reasons.push(`${list(absent)} ${absent.length > 1 ? 'are missing or were not accepted: a person has to look at them or ask for them' : 'is missing or was not accepted: a person has to look at it or ask for it'}`);
  return reasons.join('. ') || null;
}

/** Why a run with these factors must not be approved without a person, as { by, reason }; null when nothing speaks against it. */
export function approvalHold(factors) {
  const found = (factors ?? []).map(f => f.factor);
  const screening = HOLDS[found.find(f => Object.hasOwn(HOLDS, f))];
  const blocked = found.includes(BLOCKED_BEFORE.factor) ? EARLIER_BLOCK.reason : null;
  const unchecked = uncheckedReason(factors ?? []);
  const reasons = [screening, blocked, unchecked].filter(Boolean);
  if (reasons.length === 0) return null;
  return { by: screening ? 'screening' : blocked ? EARLIER_BLOCK.by : 'missing_check', reason: reasons.join('. ') };
}

const DUPLICATE_KEYS = { email: 'EMAIL', phone: 'PHONE', businessName: 'BUSINESS_NAME', taxId: 'TAX_ID' };
/** In what the stored seller equals this one, or null. Two missing values are not equal. */
export function duplicateType(seller, stored) {
  const key = Object.keys(DUPLICATE_KEYS).find(k => isStated(seller[k]) && stored[k] === seller[k]);
  return key ? DUPLICATE_KEYS[key] : null;
}
