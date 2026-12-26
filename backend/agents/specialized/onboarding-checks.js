// backend/agents/specialized/onboarding-checks.js — two rules of the onboarding agent: a check is about this seller, whatever the language
// model wrote into its plan, and a sanctions screening is clear only when every name could be compared with a list.

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isStated = (v) => isText(v) || Number.isFinite(v);

/** Parameter of a tool -> the seller fields that hold it, the first stated one counts. The forms and the tools name some differently. */
const same = (...names) => Object.fromEntries(names.map(n => [n, [n]]));
const FIELDS = {
  verify_identity: same('documentType', 'documentNumber', 'country', 'applicantId', 'documentId'),
  verify_business: { ...same('businessName', 'country', 'businessCategory', 'businessAge'), registrationNumber: ['businessRegistrationNumber', 'registrationNumber'] },
  verify_address: same('address', 'country'),
  screen_watchlist: { ...same('businessName', 'country', 'dateOfBirth'), name: ['name', 'accountHolderName'] },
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
    const value = sources.map(s => seller[s]).find(isStated) ?? seller[key];
    set(key, AS_TEXT.includes(key) && Number.isFinite(value) ? String(value) : value);
  }
  for (const claim of CLAIMS) if (Object.hasOwn(params, claim)) set(claim, seller[claim]);
  return { ...action, params };
}

/** The screening compares letter by letter on the main thread: a name of 50,000 characters blocks it for half a minute. */
const MAX_NAME = 200;
export const hasName = ({ name, businessName }) => isText(name) || isText(businessName);
export const isTooLong = ({ name, businessName }) => [name, businessName].some(n => typeof n === 'string' && n.length > MAX_NAME);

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
const HOLDS = {
  [MATCH.factor]: 'The screening reports a match on a sanctions or watch list: a person has to look at it',
  [POSSIBLE.factor]: 'The name is similar to one on the sanctions list: a person has to compare them',
  [NOT_SCREENED.factor]: 'The sanctions screening did not take place or could not read a name: a person has to do it',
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
  return hasName(data) && provenance?.list?.size > 0 && provenance.readable === true && Number.isFinite(latin) ? CLEAR : NOT_SCREENED;
}

/** One factor for all screenings of a run; null when there was none. */
export function screeningFactor(evidence) {
  const found = evidence.filter(e => e.source === 'screen_watchlist').map(readScreening);
  const factor = FACTORS.find(f => found.includes(f));
  return factor ? { ...factor } : null;
}

/** Why a run with these factors must not be approved without a person; null when the screening was clear. */
export function screeningHold(factors) {
  return HOLDS[(factors ?? []).find(f => Object.hasOwn(HOLDS, f.factor))?.factor] ?? null;
}

const DUPLICATE_KEYS = { email: 'EMAIL', phone: 'PHONE', businessName: 'BUSINESS_NAME', taxId: 'TAX_ID' };
/** In what the stored seller equals this one, or null. Two missing values are not equal. */
export function duplicateType(seller, stored) {
  const key = Object.keys(DUPLICATE_KEYS).find(k => isStated(seller[k]) && stored[k] === seller[k]);
  return key ? DUPLICATE_KEYS[key] : null;
}
