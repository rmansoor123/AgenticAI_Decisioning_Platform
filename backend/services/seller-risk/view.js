// backend/services/seller-risk/view.js — what the seller page shows of a stored seller (plan S1 Task 6): the status now, the onboarding
// decision and the honest one beside it. Pure, an explicit field list. A row can be edited from outside, so every part is checked and the
// honest decision is made again from the stored checks; an assessment with one wrong part is told to be unreadable as a whole.
import { isIsoTs } from '../../agents/core/account-security/fields.js';
import { checkResult } from './checks/result.js';
import { VERSION, VERSION_2, describeDecision, honestDecision, honestDecisionV2 } from './decision.js';

export const SELLER_STATUSES = Object.freeze(['PENDING', 'EVALUATING', 'EVALUATION_FAILED', 'ACTIVE', 'UNDER_REVIEW', 'SUSPENDED', 'BLOCKED']);
const DECISIONS = ['APPROVE', 'REVIEW', 'REJECT'];
const CLAIMS = ['kycVerified', 'bankVerified', 'preQualified', 'idVerification', 'isCompany'];
const DUPLICATE_KINDS = ['email', 'phone', 'taxId', 'businessName'];
/** As assess.js stores them: at most 100 other sellers are counted and 20 listed. */
const MAX_COUNTED = 100;
const MAX_LISTED = 20;
/** Far above what one run can find: nine checks with a few reasons and sources each. */
const MAX_CHECKS = 200;
const MAX_ID_LENGTH = 100;

function must(ok) { if (!ok) throw new Error('unreadable'); }
const listOf = (value, read) => { must(Array.isArray(value)); return value.map(read); };

/** A value outside its range is shown as none, never as the nearest valid one. */
function presentView(p) {
  return {
    decision: DECISIONS.includes(p?.decision) ? p.decision : null,
    riskScore: Number.isFinite(p?.riskScore) && p.riskScore >= 0 && p.riskScore <= 100 ? p.riskScore : null,
    evaluatedAt: isIsoTs(p?.evaluatedAt) ? p.evaluatedAt : null,
  };
}

function claimsView(claims) {
  must(CLAIMS.every(k => typeof claims[k] === 'boolean'));
  return Object.fromEntries(CLAIMS.map(k => [k, claims[k]]));
}

/** Another seller chose its own id, so one that is too long does not spoil this assessment: it is left out, as null. */
function duplicateView({ sellerId, kinds, weak }) {
  must(typeof sellerId === 'string' && sellerId !== '');
  must(Array.isArray(kinds) && kinds.length > 0 && new Set(kinds).size === kinds.length && kinds.every(k => DUPLICATE_KINDS.includes(k)));
  must(weak === kinds.every(k => k === 'businessName'));
  return { sellerId: sellerId.length <= MAX_ID_LENGTH ? sellerId : null, kinds: [...kinds], weak };
}
function duplicatesView({ status, count, more, sellers }) {
  must(status === 'done' || (status === 'unavailable' && count === 0));
  must(Number.isInteger(count) && count >= 0 && count <= MAX_COUNTED && typeof more === 'boolean' && (!more || count === MAX_COUNTED));
  must(Array.isArray(sellers) && sellers.length === Math.min(count, MAX_LISTED));
  return { status, count, more, sellers: sellers.map(duplicateView) };
}

/** The first decisions with links did not say yet whether every seller had been read; they are read as they were made. */
const LINKS_BEFORE = Object.freeze({ notCompared: false, missing: false, at: null });

/** What is stored must be what the rules make of the stored checks. Whether the seller is a company is stored with the claims. */
function decisionView(a, checks, isCompany) {
  must([VERSION, VERSION_2].includes(a.version));
  const { action, reasons, missing, contradicted, notes, simulated, links } = a.version === VERSION ? honestDecision({ checks, isCompany }) : honestDecisionV2({ checks, isCompany, links: { ...LINKS_BEFORE, ...a.links } });
  must(a.version === VERSION || (typeof a.links?.blocked === 'string' && Object.keys(links).every(k => (Object.hasOwn(a.links, k) ? a.links[k] === links[k] : Object.hasOwn(LINKS_BEFORE, k)))));
  must(a.action === action && a.simulated === simulated);
  const same = (stored, made) => must(JSON.stringify(stored) === JSON.stringify(made));
  same(listOf(a.reasons, r => r), reasons);
  const entries = (list) => listOf(list, ({ check, reason }) => ({ check, reason }));
  same(entries(a.missing), missing);
  same(entries(a.contradicted), contradicted);
  same(entries(a.notes), notes);
  return { action, reasons, missing, contradicted, notes, simulated, links };
}

function honestView(a) {
  must(isIsoTs(a.at) && Array.isArray(a.checks) && a.checks.length <= MAX_CHECKS);
  // the constructor refuses what no check can have said; its facts are not shown
  const checks = a.checks.map(c => checkResult(c));
  const claims = claimsView(a.claims);
  const { action, simulated, reasons, missing, contradicted, notes, links } = decisionView(a, checks, claims.isCompany);
  return {
    action, at: a.at, version: a.version, simulated, reasons, missing, contradicted, notes,
    sentences: describeDecision({ reasons, missing, contradicted, notes }),
    checks: checks.map(({ check, outcome, reason, basis, source, simulated: s, checkedAt }) => ({ check, outcome, reason, basis, source, simulated: s, checkedAt })),
    claims, duplicates: duplicatesView(a.duplicates), ...(links && { links }),
  };
}

/** @param {object} seller the stored data of one seller */
export function honestAssessmentView(seller) {
  const status = SELLER_STATUSES.includes(seller?.status) ? seller.status : 'unknown';
  const present = presentView(seller?.onboardingRiskAssessment);
  const stored = seller?.honestAssessment ?? null;
  if (stored === null) return { status, present, honest: null };
  try { return { status, present, honest: honestView(stored) }; } catch { return { status, present, honest: null, unreadable: true }; }
}
