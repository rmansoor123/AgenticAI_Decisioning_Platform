// backend/services/seller-risk/checks/from-tool-result.js — turns a result of the present onboarding tools into a check result
// (plan S1 Task 1). Pure; nothing is wired in. A source confirms only through a reader below, for its own check; everything else is
// unknown. The tools fill gaps with friendly values (a list that was not loaded is "no match", a refused key is "not found", a
// missing status is ACTIVE), so a reader uses only what the outside party must have said. Risk scores that mix in the country or a
// made-up list are not read.
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { CHECKS, checkResult, unknownResult } from './result.js';

const unknown = (reason, facts = {}) => ({ outcome: 'unknown', reason, facts });
const confirmed = (basis, reason, facts = {}) => ({ outcome: 'confirmed', basis, reason, facts });
const contradicted = (basis, reason, facts = {}) => ({ outcome: 'contradicted', basis, reason, facts });
const unavailable = (facts) => unknown('unavailable', facts);

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const upper = (v) => (isText(v) ? v.trim().toUpperCase() : null);
const allBool = (...values) => values.every(v => typeof v === 'boolean');

/** The patterns of the tool refuse honest documents (older US passports, British driving licences), so only a number that no country uses is malformed. */
function identityFormat(d) {
  if (!isText(d.documentNumber)) return unknown('not_provided');
  if (d.verified === true) return unknown('format_only');
  const size = (d.documentNumber.match(/[\p{L}\p{N}]/gu) ?? []).length;
  return size < 4 || size > 30 ? contradicted('format', 'malformed') : unknown('not_supported');
}

/** The checksum is a US rule: it says nothing about a bank code of another country. The country only picks the rule. */
function routingFormat(d) {
  if (!isText(d.routingNumber) || !isText(d.accountNumber)) return unknown('not_provided');
  if (d.verified === true) return unknown('format_only');
  if (!['US', 'USA'].includes(upper(d.country))) return unknown('not_supported');
  return d.verified === false ? contradicted('format', 'malformed') : unavailable();
}

/** The tool drops the note that its list was not loaded, so the caller has to bring the state of the list (getOFACStatus()). */
function listWasLoaded(list, d) {
  return list?.initialized === true && Number.isSafeInteger(list.entryCount) && list.entryCount > 0
    && isIsoTs(list.lastRefresh) && isIsoTs(d.screenedAt ?? d.verifiedAt) && Date.parse(list.lastRefresh) <= Date.parse(d.screenedAt ?? d.verifiedAt);
}
function ofac(d, { sanctionsList }) {
  if (!Array.isArray(d.matches) || typeof d.sanctionsMatch !== 'boolean' || d.sanctionsMatch !== d.matches.length > 0) return unavailable();
  const personScreened = isText(d.name);
  if (d.sanctionsMatch) {
    const topScore = d.matches[0]?.score;
    return contradicted('public_list', 'list_match', { personScreened, matchCount: Math.min(d.matches.length, 9999), topScore: typeof topScore === 'number' && topScore >= 0 && topScore <= 1 ? Math.round(topScore * 1000) / 1000 : null });
  }
  if (!personScreened) return unknown('not_provided', { personScreened });
  return listWasLoaded(sanctionsList, d) ? confirmed('public_list', 'not_listed', { listLoaded: true, personScreened }) : unavailable({ listLoaded: false, personScreened });
}

/** Only the answer of the public list; isHighRisk and riskScore mix in the made-up internal list. It covers the e-mail address only. */
function stopForumSpam(d) {
  const { appears, frequency } = d.stopForumSpam ?? {};
  if (appears === true) return contradicted('public_list', 'list_match', { emailListed: true });
  return appears === false && frequency === 0 ? confirmed('public_list', 'not_listed', { emailListed: false }) : unavailable();
}

/** Both answer proxy and hosting; the score of ip-api contains the country and is not read. */
function network(d, anonymous, hosting) {
  if (!allBool(anonymous, hosting)) return unavailable();
  const facts = { anonymousNetwork: anonymous, hostingNetwork: hosting };
  if (anonymous) return contradicted('provider', 'anonymous_network', facts);
  return hosting ? contradicted('provider', 'hosting_network', facts) : confirmed('provider', 'no_anonymous_network', facts);
}
const ipApi = (d) => network(d, d.isProxy, d.isDatacenter);
function abuseIpDb(d) {
  if (!['LOW', 'MEDIUM', 'HIGH'].includes(d.riskLevel)) return unavailable();
  return d.riskLevel === 'LOW' ? network(d, d.isTor, d.isDatacenter) : contradicted('provider', 'abuse_reports');
}

function emailRep(d) {
  if (!allBool(d.isValid, d.isDeliverable, d.isDisposable, d.suspicious)) return unavailable();
  if (d.isDisposable) return contradicted('provider', 'disposable');
  if (!d.isDeliverable) return contradicted('provider', 'undeliverable');
  if (d.suspicious) return contradicted('provider', 'suspicious');
  // a missing "deliverable" becomes true in the tool, but still costs 25 points in its score
  return d.isValid && typeof d.riskScore === 'number' && d.riskScore < 25 ? confirmed('provider', 'deliverable') : unavailable();
}
/** "Not deliverable" also stands for "could not tell" here, so it contradicts nothing. */
function abstractApi(d) {
  if (!allBool(d.isValid, d.isDeliverable, d.isDisposable)) return unavailable();
  if (d.isDisposable) return contradicted('provider', 'disposable');
  return d.isValid && d.isDeliverable ? confirmed('provider', 'deliverable') : unavailable();
}

const ACTIVE = ['ACTIVE', 'GOOD STANDING', 'REGISTERED', 'LIVE'];
const INACTIVE = /\b(INACTIVE|DISSOLVED|LIQUIDAT\w*|STRUCK OFF|CANCELL?ED|REVOKED|SUSPENDED|TERMINATED|DEREGISTERED|CEASED|CLOSED|FORFEITED|WITHDRAWN)\b/;
/** The tool takes the first hit for the name, whichever company that is, so it counts only with the number and country the seller gave. */
function openCorporates(d, { request }) {
  // an error answer (refused key, limit) looks like "not found" as well
  if (d.isRegistered !== true) return unavailable();
  const number = upper(request?.registrationNumber), country = upper(request?.country);
  if (!number || !country) return unknown('not_provided');
  if (upper(d.registrationNumber) !== number || upper(d.country)?.split('_')[0] !== country) return unavailable({ numberMatch: false });
  const status = upper(d.status);
  if (!status) return unavailable();
  if (INACTIVE.test(status)) return contradicted('public_list', 'register_inactive', { numberMatch: true });
  // the entry exists; ACTIVE is also what the tool writes when the register gives no status
  return ACTIVE.includes(status) ? confirmed('public_list', 'registered', { numberMatch: true, statusKnown: status !== 'ACTIVE' }) : unavailable({ numberMatch: true });
}

/** Says that the address exists, not who is there. An address the map does not know (or an error answer) contradicts nothing. */
function nominatim(d) {
  const signs = d.riskIndicators;
  if (d.verified !== true || !Array.isArray(signs) || !signs.every(isText)) return unavailable();
  return ['INCOMPLETE_ADDRESS', 'PO_BOX_LIKELY', 'ADDRESS_NOT_FOUND'].some(s => signs.includes(s)) ? unavailable() : confirmed('public_list', 'address_exists');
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
 * @param {object} toolResult what the tool returned: { success, data?, error? }
 * @param {{ sanctionsList?: object, request?: { registrationNumber?: string, country?: string } }} [context]
 *   sanctionsList: getOFACStatus() taken after the screening; request: what the seller gave. Without them these checks stay unknown.
 */
export function fromToolResult(check, toolResult, context) {
  if (!CHECKS.includes(check)) return unknownResult(check, 'not_supported'); // throws: no such check
  const result = plainCopy(() => toolResult);
  if (result?.success !== true) return finish(check, failure(check, result?.error), null, null);
  const data = result.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return finish(check, unavailable(), null, null);
  const checkedAt = [data.verifiedAt, data.checkedAt, data.screenedAt].find(isIsoTs) ?? null;
  const source = typeof data.source === 'string' && Object.hasOwn(SOURCES, data.source) ? data.source : null;
  if (data.simulated === true) return finish(check, unknown('simulated_source'), source, checkedAt);
  if (!source || !SOURCES[source].checks.includes(check)) return finish(check, unknown('not_supported'), source, checkedAt);
  const given = { sanctionsList: plainCopy(() => context.sanctionsList), request: plainCopy(() => context.request) };
  const answer = SOURCES[source].read(data, given);
  return finish(check, answer.outcome === 'confirmed' && !checkedAt ? unavailable() : answer, source, checkedAt);
}

function finish(check, { outcome, basis, reason, facts }, source, checkedAt) {
  if (outcome === 'unknown') return unknownResult(check, reason, { source, checkedAt, facts });
  return checkResult({ check, outcome, reason, basis, source, simulated: false, checkedAt, facts });
}
