// backend/services/seller-risk/checks/from-tool-result.js — turns a result of the present onboarding tools into a check result
// (plan S1 Task 1). Pure. A source confirms only through a reader below, for its own check; everything else is unknown. The tools fill
// gaps with friendly values or with the seller's own input, so a reader uses the `provenance` beside `data`: what the provider itself
// returned, null for what it left out. `not_provided` here means that the call lacked a value; assess.js knows whether the seller stated it.
// Risk scores that mix in the country or a made-up list are not read.
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { toPlainLatin } from '../../../agents/tools/free-apis.js';
import { CHECKS, checkResult, unknownResult } from './result.js';

const unknown = (reason, facts = {}) => ({ outcome: 'unknown', reason, facts });
const confirmed = (basis, reason, facts = {}) => ({ outcome: 'confirmed', basis, reason, facts });
const contradicted = (basis, reason, facts = {}) => ({ outcome: 'contradicted', basis, reason, facts });
const unavailable = (facts) => unknown('unavailable', facts);

const notAnswered = (facts) => unknown('not_answered', facts);

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isBool = (v) => typeof v === 'boolean';
const missing = (...values) => values.some(v => v === null || v === undefined);
const upper = (v) => (isText(v) ? v.trim().toUpperCase() : null);
/** The onboarding forms say UK, the registers and maps GB. */
const country = (v) => ({ UK: 'GB', USA: 'US' })[upper(v)] ?? upper(v);
const bare = (v) => upper(v)?.replace(/[\s\p{P}]/gu, '') || null;

/** The patterns of the tool refuse honest documents (older US passports, British driving licences), so only a number that no country uses is malformed. */
function identityFormat(d) {
  if (!isText(d.documentNumber)) return unknown('not_provided');
  if (d.verified === true) return unknown('format_only');
  const size = (d.documentNumber.match(/[\p{L}\p{N}]/gu) ?? []).length;
  return size < 4 || size > 30 ? contradicted('format', 'malformed') : unknown('not_supported');
}

const checksumFits = (nine) => [...nine].reduce((sum, digit, i) => sum + Number(digit) * [3, 7, 1][i % 3], 0) % 10 === 0;
/** Counted again here, because the tool refuses "0210-0002-1". Nine wrong digits are malformed in the US only; other numbers (SWIFT, a
 *  foreign bank code) are not what the rule is for. The country only picks the rule. */
function routingFormat(d) {
  const number = bare(d.routingNumber);
  if (!number || !isText(d.accountNumber)) return unknown('not_provided');
  if (!/^\d{9}$/.test(number)) return unknown('not_supported');
  if (checksumFits(number)) return unknown('format_only');
  return country(d.country) === 'US' ? contradicted('format', 'malformed') : unknown('not_supported');
}

/** The tool reports names from 0.85; there, one invented personal name in five "matches" (measured 2026-12-25). */
const MATCH_SCORE = 0.95;
const WEAK_SCORE = 0.85;
const LIST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** The list had 19,635 entries on 2026-12-25; far fewer means a broken download. */
const LIST_MIN_SIZE = 10000;
function listIsGood(list, screenedAt) {
  if (!Number.isSafeInteger(list?.size) || list.size < LIST_MIN_SIZE || !isIsoTs(list.downloadedAt) || !isIsoTs(screenedAt)) return false;
  const age = Date.parse(screenedAt) - Date.parse(list.downloadedAt);
  return age >= 0 && age <= LIST_MAX_AGE_MS;
}
function ofac(d, { provenance: { list, latinTopScore }, request }) {
  if (!Array.isArray(d.matches) || !isBool(d.sanctionsMatch) || d.sanctionsMatch !== d.matches.length > 0 || typeof latinTopScore !== 'number') return unavailable();
  const scores = [...d.matches.map(m => m?.score), latinTopScore];
  if (!scores.every(s => typeof s === 'number' && s >= 0 && s <= 1)) return unavailable();
  const topScore = Math.round(scores.reduce((a, b) => Math.max(a, b)) * 1000) / 1000;
  const person = toPlainLatin(d.name), business = toPlainLatin(d.businessName);
  // the name of a company in the field for the person: nobody was screened. A sole trader may trade under their own name.
  const company = request?.isCompany === false ? null : business ?? toPlainLatin(request?.businessName);
  const personScreened = isText(d.name) && (person === null || bare(person) !== bare(company));
  const facts = { personScreened, listLoaded: listIsGood(list, d.screenedAt), topScore };
  // a strong match stays one on an old list too: the name is on it, and a person has to look
  if (topScore >= MATCH_SCORE) return contradicted('public_list', 'list_match', facts);
  if (!facts.listLoaded) return unavailable(facts);
  if (d.matches.length > 0 || topScore >= WEAK_SCORE) return unknown('weak_match', facts);
  if (!personScreened) return unknown('not_provided', facts);
  // the list is in Latin letters: a name in another script never matches it
  if (person === null || (!missing(d.businessName) && d.businessName !== '' && business === null)) return unknown('not_supported', facts);
  return confirmed('public_list', 'not_listed', facts);
}

/** Only the answer of the public list; it covers the e-mail address only. */
function stopForumSpam(_d, { provenance: { asAnswered: a } }) {
  if (a?.appears === 1) return contradicted('public_list', 'list_match', { emailListed: true });
  if (missing(a?.appears, a?.frequency)) return notAnswered();
  return a.appears === 0 && a.frequency === 0 ? confirmed('public_list', 'not_listed', { emailListed: false }) : unavailable();
}

/** One bad sign is enough to contradict; to confirm, both questions must have been answered. */
function network(anonymous, hosting) {
  if (anonymous === true) return contradicted('provider', 'anonymous_network');
  if (hosting === true) return contradicted('provider', 'hosting_network');
  if (missing(anonymous, hosting)) return notAnswered();
  return anonymous === false && hosting === false ? confirmed('provider', 'no_anonymous_network') : unavailable();
}
const ipApi = (_d, { provenance: { asAnswered: a } }) => network(a?.proxy, a?.hosting);
/** 30 is where the tool itself starts to call the address risky. */
function abuseIpDb(_d, { provenance: { asAnswered: a } }) {
  const score = a?.abuseConfidenceScore;
  if (typeof score === 'number' && score > 30 && score <= 100) return contradicted('provider', 'abuse_reports');
  const found = network(a?.isTor, isText(a?.usageType) ? /data center|hosting/i.test(a.usageType) : null);
  if (found.outcome !== 'confirmed') return found;
  if (missing(score)) return notAnswered();
  return typeof score === 'number' && score >= 0 && score <= 100 ? found : unavailable();
}

function emailRep(_d, { provenance: { asAnswered: a } }) {
  if (a?.disposable === true) return contradicted('provider', 'disposable');
  if (a?.deliverable === false) return contradicted('provider', 'undeliverable');
  if (a?.suspicious === true) return contradicted('provider', 'suspicious');
  if (missing(a?.disposable, a?.deliverable, a?.suspicious, a?.reputation)) return notAnswered();
  // "none" is an address nobody has seen before: new, not bad
  return a.disposable === false && a.deliverable === true && a.suspicious === false && isText(a.reputation) && a.reputation !== 'none' ? confirmed('provider', 'deliverable') : unavailable();
}
function abstractApi(_d, { provenance: { asAnswered: a } }) {
  if (a?.disposable === true) return contradicted('provider', 'disposable');
  if (a?.deliverability === 'UNDELIVERABLE') return contradicted('provider', 'undeliverable');
  if (missing(a?.disposable, a?.deliverability)) return notAnswered();
  return a.disposable === false && a.deliverability === 'DELIVERABLE' ? confirmed('provider', 'deliverable') : unavailable();
}

const ACTIVE = ['ACTIVE', 'GOOD STANDING', 'REGISTERED', 'LIVE'];
const INACTIVE = /\b(INACTIVE|DISSOLVED|LIQUIDAT\w*|STRUCK OFF|CANCELL?ED|REVOKED|SUSPENDED|TERMINATED|DEREGISTERED|CEASED|CLOSED|FORFEITED|WITHDRAWN)\b/;
/** The tool takes the first hit for the name, whichever company that is, so it counts only when the register returned the number and
 *  country that the seller gave. */
function openCorporates(_d, { provenance: { asAnswered: a }, request }) {
  if (!a) return notAnswered();
  if (a.found === false) return unavailable({ entryFound: false }); // the tool looks at one page of a search by name: no proof of absence
  const number = bare(request?.registrationNumber), from = country(request?.country);
  if (!number || !from) return unknown('not_provided');
  if (missing(a.companyNumber, a.jurisdiction)) return notAnswered();
  // a US state is written us_de
  if (bare(a.companyNumber) !== number || !isText(a.jurisdiction) || country(a.jurisdiction.split('_')[0]) !== from) return unavailable({ numberMatch: false });
  const status = upper(a.status);
  if (a.inactive === true || INACTIVE.test(status ?? '')) return contradicted('public_list', 'register_inactive', { numberMatch: true, statusKnown: true });
  if (!status) return notAnswered({ numberMatch: true, statusKnown: false });
  return ACTIVE.includes(status) ? confirmed('public_list', 'registered', { numberMatch: true, statusKnown: true }) : unavailable({ numberMatch: true, statusKnown: false });
}

/** Says that the address exists, not who is there. An address the map does not know contradicts nothing. */
function nominatim(_d, { provenance: { asAnswered: a }, request }) {
  if (!a) return notAnswered();
  if (a.found === false) return unavailable({ entryFound: false });
  const from = country(request?.country);
  if (!from) return unknown('not_provided');
  if (missing(a.country) || (missing(a.road) && missing(a.houseNumber))) return notAnswered();
  if (country(a.country) !== from) return unavailable({ countryMatch: false });
  return (isText(a.road) || isText(a.houseNumber)) && a.type !== 'postcode' ? confirmed('public_list', 'address_exists', { countryMatch: true }) : unavailable();
}

const always = (reason) => ({ checks: CHECKS, read: () => unknown(reason) });
const only = (check, read) => ({ checks: [check], read });

/** Every `source` the present tools write. A test reads the tool files and fails when one is missing here. */
export const SOURCES = Object.freeze({
  'pre-qualified': always('claim_only'),
  simulation: always('simulated_source'),
  internal: always('simulated_source'),              // fraud-databases.js: hash of the e-mail address and a few made-up entries
  'deterministic-model': always('simulated_source'), // credit formula with a hash in it
  none: always('unavailable'),
  'format-validation': only('identity', identityFormat),
  'aba-checksum': only('bank', routingFormat),
  'ofac-local': only('sanctions', ofac),
  stopforumspam: only('fraud_lists', stopForumSpam),
  'ip-api': only('ip', ipApi),
  abuseipdb: only('ip', abuseIpDb),
  emailrep: only('email', emailRep),
  abstractapi: only('email', abstractApi),
  opencorporates: only('business', openCorporates),
  nominatim: only('address', nominatim),
});

/** A plain copy, each value read once; null for what cannot be copied (a getter that throws, a function, a promise). */
function plainCopy(read) {
  try { return structuredClone(read()) ?? null; } catch { return null; }
}

function failure(check, error) {
  const text = typeof error === 'string' ? error : '';
  if (check === 'email' && text === 'Invalid email format') return contradicted('format', 'malformed');
  if (/ is required$/.test(text)) return unknown('not_provided');
  return /not configured$/.test(text) ? unknown('not_configured') : unavailable();
}

/**
 * @param {string} check one of CHECKS
 * @param {object} toolResult what the tool returned: { success, data?, provenance?, error? }
 * @param {{ request?: { registrationNumber?: string, country?: string, businessName?: string, isCompany?: boolean } }} [context]
 *   request: what the seller gave. Without number and country a business and an address stay unknown; isCompany: only false says
 *   that a person may trade under their own name.
 */
export function fromToolResult(check, toolResult, context) {
  if (!CHECKS.includes(check)) return unknownResult(check, 'not_supported'); // throws: no such check
  const result = plainCopy(() => ({ success: toolResult.success, data: toolResult.data, error: toolResult.error }));
  if (result?.success !== true) return finish(check, failure(check, result?.error), null, null);
  const data = result.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return finish(check, unavailable(), null, null);
  const checkedAt = [data.verifiedAt, data.checkedAt, data.screenedAt].find(isIsoTs) ?? null;
  const source = typeof data.source === 'string' && Object.hasOwn(SOURCES, data.source) ? data.source : null;
  if (data.simulated === true) return finish(check, unknown('simulated_source'), source, checkedAt);
  if (!source || !SOURCES[source].checks.includes(check)) return finish(check, unknown('not_supported'), source, checkedAt);
  const given = { request: plainCopy(() => context.request), provenance: Object(plainCopy(() => toolResult.provenance)) };
  const answer = SOURCES[source].read(data, given);
  return finish(check, answer.outcome === 'confirmed' && !checkedAt ? unavailable() : answer, source, checkedAt);
}

function finish(check, { outcome, basis, reason, facts }, source, checkedAt) {
  if (outcome === 'unknown') return unknownResult(check, reason, { source, checkedAt, facts });
  return checkResult({ check, outcome, reason, basis, source, simulated: false, checkedAt, facts });
}
