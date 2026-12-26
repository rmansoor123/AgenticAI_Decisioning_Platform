// backend/services/seller-risk/assess.js — the honest assessment of one onboarding run (plan S1 Task 3): the evidence that the agent
// gathered, read again as check results, one local sanctions screening of the person, and a look for other sellers with the same
// contact data. The agent is not run again and nobody outside is asked. Stores codes and seller ids, never a name, number or answer.
import { getDbBackendType } from '../../shared/common/database-factory.js';
import { isReference, isSoleTrader } from '../../agents/tools/person-name.js';
import { fromToolResult } from './checks/from-tool-result.js';
import { CHECKS, unknownResult } from './checks/result.js';
import { honestDecision, honestDecisionV2, linkAnswerOf } from './decision.js';
import { assessedWith } from './verification/outside.js';

export const LIMIT_MS = 5000;
const CHECK_OF_TOOL = { verify_identity: 'identity', verify_business: 'business', verify_address: 'address', screen_watchlist: 'sanctions', check_fraud_databases: 'fraud_lists', verify_bank_account: 'bank', check_financial_history: 'credit', verify_email: 'email', check_ip_reputation: 'ip' };
const DUPLICATE_KINDS = ['email', 'phone', 'taxId', 'businessName'];
const DUPLICATE_LIMIT = 100;
const SHOWN_DUPLICATES = 20;
/** The screening compares letter by letter on the main thread: a name of 50,000 characters blocks it for half a minute. */
const MAX_NAME = 200;

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const asText = (v) => (isText(v) || Number.isFinite(v) ? String(v).trim() : null);
const plain = (v) => asText(v)?.toLowerCase() ?? null;
const bare = (v) => plain(v)?.replace(/[\s\p{P}]/gu, '') || null;

/** The result of `run`, or an error after `ms`; a hanging dependency is given up, not waited for. */
export async function withLimit(run, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'timeout' })), ms); });
  try { return await Promise.race([run(), late]); } finally { clearTimeout(timer); }
}

function freeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(freeze);
  return value;
}

/** A model may plan the calls and pick their parameters, so a result counts only when it is about this seller. */
const ABOUT = {
  identity: ['documentNumber', bare], bank: ['routingNumber', bare], email: ['email', plain], fraud_lists: ['email', plain], ip: ['ipAddress', plain], address: ['address', plain],
};
const isBlank = (v) => v === undefined || v === null || v === '';
const subjectsOf = (check, data) => (check === 'sanctions' ? [data?.name, data?.businessName] : [data?.[ABOUT[check]?.[0]]]);
function isAbout(check, data, seller) {
  if (check === 'sanctions') {
    const known = [bare(personOf(seller)), bare(seller.businessName)];
    return subjectsOf(check, data).every(v => !isText(v) || known.includes(bare(v)));
  }
  const [field, same] = ABOUT[check] ?? [];
  const value = data?.[field];
  return isBlank(value) || (same(value) !== null && same(value) === same(seller[field]));
}

/** The data with its references (enforce mode of the safety hooks) resolved, for the comparison only: neither the evidence nor the assessment gets the text. */
function readable(data, resolveRefs) {
  try { return resolveRefs(data) ?? data; } catch { return data; }
}

const personOf = (seller) => [seller.name, seller.accountHolderName].find(isText) ?? null;
/** The onboarding forms call it businessRegistrationNumber, the tools registrationNumber. */
const registerNumberOf = (seller) => asText(seller.businessRegistrationNumber) ?? asText(seller.registrationNumber);

/** What the seller has to state for a check; a value of blanks and dashes is none. */
const NEEDS = {
  identity: s => [s.documentNumber], bank: s => [s.routingNumber, s.accountNumber], business: s => [registerNumberOf(s), s.country, s.businessName], address: s => [s.address, s.country],
  fraud_lists: s => [s.email], email: s => [s.email], ip: s => [s.ipAddress], credit: s => [s.businessName, s.taxId],
};
const isStated = (v) => bare(v) !== null || (typeof v === 'object' && v !== null);
/** The adapter sees one call only and says "not provided" when the call lacked a value. A model picks the parameters of a call, so a value
 *  that the seller stated may be missing there: then the check was not made with the seller's data. An answer that does not say whom it is
 *  about confirms nothing either; what speaks against the seller stays, for a person to look at. */
function ofSeller(check, data, result, seller) {
  const lacking = result.outcome === 'unknown' && result.reason === 'not_provided';
  const aboutNobody = result.outcome === 'confirmed' && Object.hasOwn(ABOUT, check) && subjectsOf(check, data).every(isBlank);
  if (!lacking && !aboutNobody) return result;
  return NEEDS[check](seller).every(isStated) ? unknownResult(check, 'not_run') : lacking ? result : unknownResult(check, 'not_provided');
}

/** What the seller stated: listed, never a confirmation. isCompany is a claim too: only a stated sole trader is none. */
function claimsOf(seller) {
  return { kycVerified: Boolean(seller.kycVerified), bankVerified: Boolean(seller.bankVerified), preQualified: Boolean(seller._preQualified), idVerification: seller.idVerification?.isValid === true, isCompany: !isSoleTrader(seller.businessType) };
}

/** Two names are asked about: the person (here, on the local list) and the business (by the agent). The onboarding forms send no person
 *  to the agent; "no person screened" of its result is therefore answered by the screening here. */
async function screenedPerson(seller, context, screenPerson, limitMs) {
  const person = personOf(seller);
  if (!person) return unknownResult('sanctions', 'not_provided');
  if (person.length > MAX_NAME) return unknownResult('sanctions', 'not_supported');
  const own = await withLimit(() => screenPerson(person), limitMs).then(r => fromToolResult('sanctions', r, context), () => unknownResult('sanctions', 'unavailable'));
  // a null or odd answer names no source; for the reader that is the same as no answer
  return own.reason === 'not_supported' && own.source === null ? unknownResult('sanctions', 'unavailable') : own;
}
async function sanctionsOf(found, seller, context, screenPerson, limitMs, noEvidence) {
  const results = [await screenedPerson(seller, context, screenPerson, limitMs)];
  let businessScreened = false;
  for (const { data, result } of found) {
    // a call without any name screened nobody
    if (result.outcome === 'unknown' && data && !subjectsOf('sanctions', data).some(isText)) continue;
    const business = bare(seller.businessName);
    if (['confirmed/not_listed', 'unknown/not_provided'].includes(`${result.outcome}/${result.reason}`)) businessScreened ||= business !== null && [bare(data?.businessName), bare(data?.name)].includes(business);
    else results.push(result);
  }
  if (context.request.isCompany && !businessScreened && results.length === 1) results.push(unknownResult('sanctions', isText(seller.businessName) ? noEvidence : 'not_provided'));
  return results;
}

/** One entry per finding; a second round of the agent often repeats a call. */
const once = (results) => results.filter((r, i) => results.findIndex(o => ['check', 'outcome', 'reason', 'source'].every(k => o[k] === r[k])) === i);

const valuesOf = (seller) => Object.fromEntries(DUPLICATE_KINDS.map(k => [k, asText(seller[k])]).filter(([, v]) => v !== null));

/** Only Postgres is supported: the other backends swallow a failed statement and answer with whole, unfiltered rows or with none. */
export const onPostgres = () => getDbBackendType() === 'postgres';

const failed = (code) => Object.assign(new Error(code), { code });
/** A row of the query names a seller and has every selected column. */
const isRow = (r) => isText(r?.seller_id) && DUPLICATE_KINDS.every(k => Object.hasOwn(r, k));
const equalKinds = (row, values) => Object.keys(values).filter(k => asText(row[k]) === values[k]);

/** Looks up other sellers with an equal e-mail, phone, tax id or business name; reads these columns only, not whole rows. Throws when
 *  the answer is not that of the query, so that a failed lookup never reads as "no duplicates". */
export function duplicateFinder(db, { isPostgres = onPostgres } = {}) {
  return async (seller) => {
    const values = valuesOf(seller);
    const kinds = Object.keys(values);
    if (kinds.length === 0) return [];
    const columns = DUPLICATE_KINDS.map(k => `data->>'${k}' AS "${k}"`).join(', ');
    if (!isPostgres()) throw failed('not_postgres');
    const rows = await db.raw(`SELECT seller_id, ${columns} FROM sellers WHERE seller_id <> ? AND (${kinds.map(k => `data->>'${k}' = ?`).join(' OR ')}) LIMIT ?`,
      [String(seller.sellerId ?? ''), ...kinds.map(k => values[k]), DUPLICATE_LIMIT + 1]);
    if (!Array.isArray(rows) || !rows.every(r => isRow(r) && r.seller_id !== seller.sellerId && equalKinds(r, values).length > 0)) throw failed('not_the_query');
    return rows;
  };
}

/** A business name alone is weak: many firms share one. */
function duplicatesOf(rows, seller) {
  if (!rows.every(isRow)) throw failed('not_the_query');
  const values = valuesOf(seller);
  const sellers = rows.filter(r => r.seller_id !== seller.sellerId)
    .map(r => ({ sellerId: r.seller_id, kinds: equalKinds(r, values) })).filter(d => d.kinds.length > 0)
    .map(d => ({ ...d, weak: d.kinds.every(k => k === 'businessName') }));
  const counted = sellers.slice(0, DUPLICATE_LIMIT);
  return { status: 'done', count: counted.length, weakCount: counted.filter(d => d.weak).length, more: sellers.length > DUPLICATE_LIMIT, sellers: counted.slice(0, SHOWN_DUPLICATES) };
}

/** What the assessment takes of an agent run. reason() does not reject when something breaks inside: it answers { error, result:
 *  { success: false, error } }, without evidence, although checks may have run by then. */
export function runOf(agentResult) {
  const result = agentResult?.result;
  return { evidence: result?.evidence, runFailed: Boolean(agentResult?.error || result?.error) || result?.success === false || !Array.isArray(result?.evidence) };
}

/**
 * @param {object} input sellerData: as the agent saw it; evidence: `result.evidence` of the run, every call of every round
 *   ({ source: tool, data, success, provenance? }); screenPerson(name): a local screening; findDuplicates(sellerData): rows of
 *   other sellers; now: clock in ms; resolveRefs(data): a copy of the data with the references of the safety hooks resolved;
 *   runFailed: then a check without evidence is unavailable, because nobody knows whether it ran; links: the link assessment or a promise
 *   of it, then the decision is v2. It is waited for beside the other two and no longer than they are; later it counts as unavailable;
 *   verified: answers of outside checks (answersFor or resultsFor in verification/service.js) or a promise of them, waited for in the same way, later none;
 *   hashKey: `secret` of resolvePaymentsHashKey, marks what they were about; without it the page does not count them.
 */
export async function assessSeller({ sellerData, evidence, screenPerson, findDuplicates, now, runFailed = false, resolveRefs = (data) => data, links, verified, hashKey, limitMs = LIMIT_MS }) {
  const seller = sellerData ?? {};
  const claims = claimsOf(seller);
  const context = { request: { registrationNumber: registerNumberOf(seller), country: asText(seller.country), businessName: asText(seller.businessName), isCompany: claims.isCompany } };

  const noEvidence = runFailed ? 'unavailable' : 'not_run';

  const found = Object.fromEntries(CHECKS.map(c => [c, []]));
  for (const item of Array.isArray(evidence) ? evidence : []) {
    const check = Object.hasOwn(CHECK_OF_TOOL, item?.source ?? '') ? CHECK_OF_TOOL[item.source] : null;
    if (!check) continue;
    const data = readable(item.data, resolveRefs);
    // a call without data (denied, withheld, failed) is about nobody in particular and counts as unavailable
    if (isAbout(check, data, seller)) {
      const result = fromToolResult(check, { success: item.success, data, error: item.error, provenance: item.provenance }, context);
      // sanctions: sanctionsOf decides by the names of the seller
      found[check].push({ data, result: check === 'sanctions' ? result : ofSeller(check, data, result, seller) });
    }
    // an expired reference: there was an answer, but about whom is not known any more
    else if (subjectsOf(check, data).some(v => isReference(v))) found[check].push({ data, result: unknownResult(check, 'unavailable') });
  }

  const [sanctions, duplicates, linkAnswer, answers] = await Promise.all([
    sanctionsOf(found.sanctions, seller, context, screenPerson, limitMs, noEvidence),
    withLimit(() => findDuplicates(seller), limitMs).then(rows => duplicatesOf(rows, seller)).catch(() => ({ status: 'unavailable', count: 0, weakCount: 0, more: false, sellers: [] })),
    links === undefined ? undefined : withLimit(async () => links, limitMs).then(linkAnswerOf, () => linkAnswerOf(null)),
    verified === undefined ? undefined : withLimit(async () => verified, limitMs).catch(() => undefined),
  ]);
  const own = once(CHECKS.flatMap(c => {
    if (c === 'sanctions') return sanctions;
    return found[c].length > 0 ? found[c].map(f => f.result) : [unknownResult(c, noEvidence)];
  }));
  const { checks, verification, verificationSetAside } = assessedWith(seller, own, answers, hashKey);

  const { version, action, reasons, missing, contradicted, notes, simulated } = links === undefined
    ? honestDecision({ checks, isCompany: claims.isCompany }) : honestDecisionV2({ checks, isCompany: claims.isCompany, links: linkAnswer });
  return freeze({ version, at: new Date(now()).toISOString(), action, reasons, missing, contradicted, notes, simulated, claims, checks, duplicates, ...(links !== undefined && { links: linkAnswer }), ...(verification && { verification }), ...(verificationSetAside && { verificationSetAside }) });
}
