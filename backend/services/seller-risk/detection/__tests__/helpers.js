// Stored assessments for the tests of plan S3 Task 3, made by the real code where it matters: check results and the honest decision.
import { checkResult, CHECKS, unknownResult } from '../../checks/result.js';
import { honestDecisionV2, linkAnswerOf } from '../../decision.js';
import { strengthOf } from '../../links/rules.js';
import { assessedWith } from '../../verification/outside.js';

export const AT = '2026-12-26T10:00:00.000Z', LATER = '2026-12-26T11:00:00.000Z';
const FACTS = { bank: { ownershipMatch: true }, sanctions: { listLoaded: true, personScreened: true }, business: { statusKnown: true } };
const copy = (x) => JSON.parse(JSON.stringify(x));
const said = (outcome) => (check, reason) => checkResult({ check, outcome, reason, basis: reason === 'malformed' ? 'format' : 'provider', source: 'test', simulated: false, checkedAt: AT, facts: FACTS[check] ?? {} });
export const confirmed = said('confirmed'), contradicted = said('contradicted');

export function linksOf({ links = [], blocked = null, at = AT, ...over } = {}) {
  const members = links.filter(([, kinds]) => strengthOf(kinds) === 'strong').map(([sellerId, kinds, isBlocked = false]) => ({ sellerId, step: 1, blocked: isBlocked, via: { sellerId: 'ME', kinds, reasons: [], current: true } }));
  return {
    version: 'seller-links-v1', at, status: 'done', reason: null, links: links.map(([sellerId, kinds, isBlocked = false]) => ({ sellerId, strength: strengthOf(kinds), kinds, reasons: [], blocked: isBlocked, simulated: false, current: true })), linkCount: links.length,
    crowds: [], crowdCount: 0, group: { status: 'done', members, memberCount: members.length, steps: members.length > 0 ? 1 : 0, tooLarge: false, nearestBlocked: members.some(m => m.blocked) ? 1 : null }, groupPartial: false, blocked, notCompared: 0, notComparedMore: false, unreadableKinds: [], different: { taxId: 1 }, missing: 0, partial: false, simulated: false, ...over,
  };
}
export const BLOCKED_LINK = linksOf({ links: [['SLR-OLD', ['bankAccount'], true]], blocked: 'linked_to_blocked' });

/** results: check results; every other check has not been run. */
export function honestOf(results = [], { at = AT, duplicates = { status: 'done', count: 0, weakCount: 0, more: false, sellers: [] }, links = null, ...over } = {}) {
  const checks = [...results, ...CHECKS.filter(c => !results.some(r => r.check === c)).map(c => unknownResult(c, 'not_run'))];
  const claims = { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true };
  return copy({ ...honestDecisionV2({ checks, isCompany: true, links: linkAnswerOf(links) }), at, claims, checks, duplicates, ...over });
}
export const GOOD = [confirmed('identity', 'verified'), confirmed('bank', 'verified'), confirmed('email', 'deliverable')];
export const BAD = [contradicted('bank', 'mismatch'), contradicted('email', 'disposable'), confirmed('identity', 'verified')];

/** A db_ops that answers the two questions of review-list.js as Postgres does: a count comes as text. */
export const waitingDb = (rows, failed = 0) => ({ raw: async (sql, [limit] = []) => (sql.includes('EVALUATION_FAILED') ? [{ failed: String(failed) }] : Array.isArray(rows) ? rows.slice(0, limit) : rows) });

/** The details that an outside check is about, invented; and an assessment that counts the answers of such checks about them. */
export const KEY = 'ab'.repeat(32);
export const DETAILS = Object.freeze({ sellerId: 'ME', name: 'Ann Invented', accountHolderName: 'Ann Invented', businessName: 'Invented Crates Ltd', documentNumber: 'P94837201', country: 'US', routingNumber: '110000000', accountNumber: '1111222233' });
export function honestWithAnswers(results, { setAside = [], about = DETAILS, ...options } = {}) {
  const { checks, ...fields } = assessedWith(about, honestOf([], options).checks.map(c => checkResult(c)), { results, setAside }, KEY);
  return honestOf(checks, { ...options, ...copy(fields) });
}
