// backend/services/seller-risk/view.js — what the seller page shows of a stored seller (plan S1 Task 6): the decision that takes effect and
// the honest one beside it. Pure, an explicit field list. A row can be edited from outside, so every part is checked; an assessment with one
// wrong part is told to be unreadable as a whole, because the rest could then mislead.
import { isIsoTs } from '../../agents/core/account-security/fields.js';
import { CHECKS, checkResult } from './checks/result.js';
import { REASON_TEXTS, describeDecision } from './decision.js';

const DECISIONS = ['APPROVE', 'REVIEW', 'REJECT'];
const CLAIMS = ['kycVerified', 'bankVerified', 'preQualified', 'idVerification', 'isCompany'];
const DUPLICATE_KINDS = ['email', 'phone', 'taxId', 'businessName'];

function must(ok) { if (!ok) throw new Error('unreadable'); }
const listOf = (value, read) => { must(Array.isArray(value)); return value.map(read); };
const sameItems = (a, b) => a.length === b.length && a.every(x => b.includes(x));

function presentView(p) {
  return {
    decision: DECISIONS.includes(p?.decision) ? p.decision : null,
    riskScore: Number.isFinite(p?.riskScore) ? p.riskScore : null,
    evaluatedAt: isIsoTs(p?.evaluatedAt) ? p.evaluatedAt : null,
  };
}

function entryView({ check, reason }) {
  must(CHECKS.includes(check) && typeof reason === 'string' && Object.hasOwn(REASON_TEXTS, reason));
  return { check, reason };
}

/** The constructor refuses what no check can have said. Its facts are not shown. */
function checkView(item) {
  const { check, outcome, reason, basis, source, simulated, checkedAt } = checkResult(item);
  return { check, outcome, reason, basis, source, simulated, checkedAt };
}

function claimsView(claims) {
  must(CLAIMS.every(k => typeof claims[k] === 'boolean'));
  return Object.fromEntries(CLAIMS.map(k => [k, claims[k]]));
}

function duplicatesView({ status, count, more, sellers }) {
  must(['done', 'unavailable'].includes(status) && Number.isInteger(count) && typeof more === 'boolean');
  const shown = listOf(sellers, ({ sellerId, kinds, weak }) => {
    must(typeof sellerId === 'string' && sellerId !== '' && typeof weak === 'boolean');
    must(Array.isArray(kinds) && kinds.length > 0 && kinds.every(k => DUPLICATE_KINDS.includes(k)));
    return { sellerId, kinds: [...kinds], weak };
  });
  must(count >= shown.length);
  return { status, count, more, sellers: shown };
}

function honestView(a) {
  const { action, at, version, simulated } = a;
  must(isIsoTs(at) && typeof version === 'string' && /^seller-honest-v\d{1,3}$/.test(version) && typeof simulated === 'boolean');
  const [missing, contradicted, notes] = [a.missing, a.contradicted, a.notes].map(l => listOf(l, entryView));
  // the reasons follow from the two lists, and the action from the reasons
  const reasons = listOf(a.reasons, r => r);
  must(sameItems(reasons, [...contradicted.map(e => `${e.check}_contradicted`), ...(missing.length > 0 ? ['required_check_missing'] : [])]));
  must(action === (reasons.length === 0 ? 'APPROVE' : 'REVIEW'));
  return {
    action, at, version, simulated, reasons, missing, contradicted, notes,
    sentences: describeDecision({ reasons, missing, contradicted, notes }),
    checks: listOf(a.checks, checkView), claims: claimsView(a.claims), duplicates: duplicatesView(a.duplicates),
  };
}

/** @param {object} seller the stored data of one seller */
export function honestAssessmentView(seller) {
  const present = presentView(seller?.onboardingRiskAssessment);
  const stored = seller?.honestAssessment ?? null;
  if (stored === null) return { present, honest: null };
  try { return { present, honest: honestView(stored) }; } catch { return { present, honest: null, unreadable: true }; }
}
