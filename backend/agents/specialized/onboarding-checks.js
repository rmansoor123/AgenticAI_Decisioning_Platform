// backend/agents/specialized/onboarding-checks.js — two rules of the onboarding agent: a check is about this seller, whatever the language
// model wrote into its plan, and a sanctions screening is clear only when a person was screened and every name could be compared with a list.
import { isBlank, isReference, isSoleTrader, nameKey, namesPerson } from '../tools/person-name.js';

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
/** Statements of the seller that make a tool skip its check. Passed on where the plan has them, never added, never invented. */
const CLAIMS = ['kycVerified', 'bankVerified', '_preQualified', 'idVerification'];
/** The tools call string methods on these. */
const AS_TEXT = ['accountNumber', 'routingNumber', 'documentNumber'];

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
  for (const claim of CLAIMS) if (Object.hasOwn(params, claim)) set(claim, seller[claim]);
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

/** Why a run with these factors must not be approved without a person, as { by, reason }; null when nothing speaks against it. */
export function approvalHold(factors) {
  const found = (factors ?? []).map(f => f.factor);
  const screening = HOLDS[found.find(f => Object.hasOwn(HOLDS, f))];
  const blocked = found.includes(BLOCKED_BEFORE.factor);
  if (!screening) return blocked ? { ...EARLIER_BLOCK } : null;
  return { by: 'screening', reason: blocked ? `${screening}. ${EARLIER_BLOCK.reason}` : screening };
}

const DUPLICATE_KEYS = { email: 'EMAIL', phone: 'PHONE', businessName: 'BUSINESS_NAME', taxId: 'TAX_ID' };
/** In what the stored seller equals this one, or null. Two missing values are not equal. */
export function duplicateType(seller, stored) {
  const key = Object.keys(DUPLICATE_KEYS).find(k => isStated(seller[k]) && stored[k] === seller[k]);
  return key ? DUPLICATE_KEYS[key] : null;
}
