// seller plan S1 Task 6: what the seller page gets of a stored seller. The assessments are made by the real assessSeller and stored as JSON;
// a row that somebody changed is told to be unreadable, never half shown and never an error.
import { describe, it, expect } from 'vitest';
import { assessSeller } from '../assess.js';
import { checkResult } from '../checks/result.js';
import { describeDecision, honestDecision } from '../decision.js';
import { honestAssessmentView } from '../view.js';

const AT = '2026-12-25T12:00:00.000Z';
const SECRET = 'SECRET-VALUE';
const SELLER = { sellerId: 'SLR-1', businessName: 'Bluebird Ltd', accountHolderName: 'Ann Example', email: 'ann@example.com', phone: '+15550100', taxId: '987654321', bankVerified: true };
const twin = (id, over = {}) => ({ seller_id: id, email: SELLER.email, phone: null, taxId: null, businessName: null, ...over });
const stored = async (rows = [twin('SLR-2'), twin('SLR-3', { email: null, businessName: SELLER.businessName })]) => JSON.parse(JSON.stringify(await assessSeller({
  sellerData: SELLER, evidence: [], screenPerson: async () => { throw new Error('x'); }, findDuplicates: async () => rows, now: () => Date.parse(AT) })));
const PRESENT = { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT, reasoning: SECRET, signals: [SECRET], agentEvaluation: { chainOfThought: [SECRET] } };
const row = (honestAssessment, over = {}) => ({ ...SELLER, secret: SECRET, onboardingRiskAssessment: PRESENT, honestAssessment, ...over });
const unreadable = (seller) => { const v = honestAssessmentView(seller); expect(v).toEqual({ present: { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT }, honest: null, unreadable: true }); };

describe('honestAssessmentView', () => {
  it('has the listed fields only', async () => {
    const a = await stored();
    const v = honestAssessmentView(row({ ...a, more: SECRET, claims: { ...a.claims, more: SECRET }, duplicates: { ...a.duplicates, more2: SECRET, sellers: a.duplicates.sellers.map(s => ({ ...s, email: SECRET })) }, missing: a.missing.map(m => ({ ...m, more: SECRET })) }));
    expect(v.present).toEqual({ decision: 'APPROVE', riskScore: 20, evaluatedAt: AT });
    expect(Object.keys(v)).toEqual(['present', 'honest']);
    expect(Object.keys(v.honest)).toEqual(['action', 'at', 'version', 'simulated', 'reasons', 'missing', 'contradicted', 'notes', 'sentences', 'checks', 'claims', 'duplicates']);
    for (const c of v.honest.checks) expect(Object.keys(c)).toEqual(['check', 'outcome', 'reason', 'basis', 'source', 'simulated', 'checkedAt']);
    expect(v.honest).toMatchObject({ action: 'REVIEW', at: AT, version: 'seller-honest-v1', simulated: false, sentences: describeDecision(a), missing: a.missing, claims: a.claims });
    expect(v.honest.duplicates).toEqual({ status: 'done', count: 2, more: false, sellers: [{ sellerId: 'SLR-2', kinds: ['email'], weak: false }, { sellerId: 'SLR-3', kinds: ['businessName'], weak: true }] });
    expect(JSON.stringify(v)).not.toMatch(/SECRET|ann|bluebird|15550100|987654321/i);
  });

  it('reads contradictions, notes, an approval and a simulated run', () => {
    const facts = { ownershipMatch: true, listLoaded: true, personScreened: true, statusKnown: true };
    const sim = (check, outcome, reason) => checkResult({ check, outcome, reason, basis: 'provider', source: 'seller-simulator', simulated: true, checkedAt: AT, facts });
    const good = [['identity', 'verified'], ['business', 'registered'], ['sanctions', 'not_listed'], ['bank', 'verified']].map(([c, r]) => sim(c, 'confirmed', r));
    const claims = { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true };
    const duplicates = { status: 'unavailable', count: 0, weakCount: 0, more: false, sellers: [] };
    const read = (checks) => honestAssessmentView(row(JSON.parse(JSON.stringify({ ...honestDecision({ checks, isCompany: true }), at: AT, claims, checks, duplicates })))).honest;
    expect(read([...good, sim('ip', 'contradicted', 'hosting_network')])).toMatchObject({ action: 'APPROVE', simulated: true, reasons: [], notes: [{ check: 'ip', reason: 'hosting_network' }], duplicates: { status: 'unavailable' } });
    const bad = read([...good, sim('sanctions', 'contradicted', 'list_match')]);
    expect(bad).toMatchObject({ action: 'REVIEW', reasons: ['sanctions_contradicted'], contradicted: [{ check: 'sanctions', reason: 'list_match' }] });
    expect(bad.sentences[0]).toMatch(/not proof/);
    expect(bad.checks.every(c => c.simulated)).toBe(true);
  });

  it('a seller without an assessment, or without any decision', () => {
    for (const none of [undefined, null]) expect(honestAssessmentView(row(none))).toEqual({ present: { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT }, honest: null });
    for (const seller of [undefined, null, {}, 'x', { onboardingRiskAssessment: 'x' }]) expect(honestAssessmentView(seller)).toEqual({ present: { decision: null, riskScore: null, evaluatedAt: null }, honest: null });
  });

  it('a present decision with odd values shows none of them', () => {
    expect(honestAssessmentView({ onboardingRiskAssessment: { decision: '<b>x</b>', riskScore: SECRET, evaluatedAt: SECRET } }).present).toEqual({ decision: null, riskScore: null, evaluatedAt: null });
    expect(honestAssessmentView({ onboardingRiskAssessment: { decision: { a: SECRET }, riskScore: Infinity, evaluatedAt: 5 } }).present).toEqual({ decision: null, riskScore: null, evaluatedAt: null });
  });

  it('an assessment that is no assessment is unreadable', () => {
    for (const x of ['x', 5, true, [], {}, { action: 'APPROVE' }]) unreadable(row(x));
  });

  it('one wrong field makes the whole assessment unreadable', async () => {
    const a = await stored();
    const change = {
      action: ['REJECT', 'APPROVE', null], at: ['yesterday', null], version: [SECRET, null], simulated: ['no', undefined], reasons: [[SECRET], ['bank_contradicted'], [], null, 'x'],
      missing: [[], null, [{ check: 'constructor', reason: 'not_run' }], [{ check: 'bank', reason: 'constructor' }], [null]], contradicted: [[{ check: 'bank', reason: 'mismatch' }], 5], notes: [[{ check: 'ip', reason: SECRET }], null],
      checks: [null, [null], [{ ...a.checks[0], outcome: 'confirmed' }], [{ ...a.checks[0], source: `${SECRET} 1` }], [{ ...a.checks[0], name: SECRET }]],
      claims: [null, { ...a.claims, kycVerified: SECRET }], duplicates: [null, { ...a.duplicates, status: SECRET }, { ...a.duplicates, count: SECRET }, { ...a.duplicates, count: 0 }, { ...a.duplicates, sellers: [{ sellerId: { a: 1 }, kinds: ['email'], weak: false }] }, { ...a.duplicates, sellers: [{ sellerId: 'SLR-2', kinds: [SECRET], weak: false }] }],
    };
    for (const [field, values] of Object.entries(change)) for (const value of values) unreadable(row({ ...a, [field]: value }));
  });
});
