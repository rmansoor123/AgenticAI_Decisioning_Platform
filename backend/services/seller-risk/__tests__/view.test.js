// seller plan S1 Task 6: what the seller page gets of a stored seller. The assessments are made by the real assessSeller and stored as JSON;
// a row that somebody changed is told to be unreadable, never half shown and never an error.
import { describe, it, expect } from 'vitest';
import { assessSeller } from '../assess.js';
import { CHECKS, checkResult, unknownResult } from '../checks/result.js';
import { describeDecision, honestDecision, honestDecisionV2 } from '../decision.js';
import { honestAssessmentView } from '../view.js';
import { planSellers } from '../simulator/plan.js';
import { createSimulatedProvider } from '../simulator/provider.js';
import { verifyBankAccountFree, verifyIdentityDeterministic } from '../../../agents/tools/free-apis.js';

const AT = '2026-12-25T12:00:00.000Z';
const SECRET = 'SECRET-VALUE';
const SELLER = { sellerId: 'SLR-1', businessName: 'Bluebird Ltd', accountHolderName: 'Ann Example', email: 'ann@example.com', phone: '+15550100', taxId: '987654321', bankVerified: true };
const twin = (id, over = {}) => ({ seller_id: id, email: SELLER.email, phone: null, taxId: null, businessName: null, ...over });
const stored = async (rows = [twin('SLR-2'), twin('SLR-3', { email: null, businessName: SELLER.businessName })]) => JSON.parse(JSON.stringify(await assessSeller({
  sellerData: SELLER, evidence: [], screenPerson: async () => { throw new Error('x'); }, findDuplicates: async () => rows, now: () => Date.parse(AT) })));
const PRESENT = { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT, reasoning: SECRET, signals: [SECRET], agentEvaluation: { chainOfThought: [SECRET] } };
const row = (honestAssessment, over = {}) => ({ ...SELLER, status: 'ACTIVE', secret: SECRET, onboardingRiskAssessment: PRESENT, honestAssessment, ...over });
const unreadable = (seller) => { const v = honestAssessmentView(seller); expect(v).toEqual({ status: 'ACTIVE', present: { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT }, honest: null, unreadable: true }); };

describe('honestAssessmentView', () => {
  it('has the listed fields only', async () => {
    const a = await stored();
    const v = honestAssessmentView(row({ ...a, more: SECRET, claims: { ...a.claims, more: SECRET }, duplicates: { ...a.duplicates, more2: SECRET, sellers: a.duplicates.sellers.map(s => ({ ...s, email: SECRET })) }, missing: a.missing.map(m => ({ ...m, more: SECRET })) }));
    expect(v.present).toEqual({ decision: 'APPROVE', riskScore: 20, evaluatedAt: AT });
    expect(Object.keys(v)).toEqual(['status', 'present', 'honest']);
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
    for (const none of [undefined, null]) expect(honestAssessmentView(row(none))).toEqual({ status: 'ACTIVE', present: { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT }, honest: null });
    for (const seller of [undefined, null, {}, 'x', { onboardingRiskAssessment: 'x' }]) expect(honestAssessmentView(seller)).toEqual({ status: 'unknown', present: { decision: null, riskScore: null, evaluatedAt: null }, honest: null });
  });

  it('a present decision with odd values shows none of them', () => {
    expect(honestAssessmentView({ onboardingRiskAssessment: { decision: '<b>x</b>', riskScore: SECRET, evaluatedAt: SECRET } }).present).toEqual({ decision: null, riskScore: null, evaluatedAt: null });
    expect(honestAssessmentView({ onboardingRiskAssessment: { decision: { a: SECRET }, riskScore: Infinity, evaluatedAt: 5 } }).present).toEqual({ decision: null, riskScore: null, evaluatedAt: null });
    const score = (riskScore) => honestAssessmentView({ onboardingRiskAssessment: { riskScore } }).present.riskScore;
    expect([0, 100, 12.5].map(score)).toEqual([0, 100, 12.5]);
    expect([-1, 100.1, 1e9, NaN, '50'].map(score)).toEqual([null, null, null, null, null]);   // not cut to 0 or 100
  });

  it('the status as it is now: a known one, or unknown', () => {
    const status = (v) => honestAssessmentView({ status: v }).status;
    for (const known of ['PENDING', 'EVALUATING', 'EVALUATION_FAILED', 'ACTIVE', 'UNDER_REVIEW', 'SUSPENDED', 'BLOCKED']) expect(status(known)).toBe(known);
    for (const other of ['active', SECRET, '', null, undefined, 5, ['ACTIVE'], 'constructor']) expect(status(other)).toBe('unknown');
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

  it('lists that do not follow from the checks are unreadable, also when they agree with each other', async () => {
    const a = await stored();
    const approved = { ...a, action: 'APPROVE', reasons: [], missing: [], contradicted: [], notes: [] };
    unreadable(row(approved));
    unreadable(row({ ...approved, checks: [] }));
    unreadable(row({ ...a, notes: [{ check: 'ip', reason: 'hosting_network' }] }));
    unreadable(row({ ...a, missing: a.missing.slice(1) }));
    unreadable(row({ ...a, missing: a.missing.map(m => ({ ...m, reason: 'not_configured' })) }));
    unreadable(row({ ...a, simulated: true }));
    unreadable(row({ ...a, claims: { ...a.claims, isCompany: false } }));   // then the register would not be needed
    unreadable(row({ ...a, version: 'seller-honest-v2' }));
  });

  it('v2: the answer about links is shown with the decision, and must fit it', async () => {
    const v1 = await stored();
    const make = (links) => { const { required: _r, ...d } = honestDecisionV2({ checks: v1.checks.map(c => checkResult(c)), isCompany: true, links }); return JSON.parse(JSON.stringify({ ...v1, ...d })); };
    for (const [blocked, groupPartial] of [['linked_to_blocked', false], ['near_blocked', true], ['none', true], ['none', false], ['unavailable', true], ['off', true]]) {
      const a = make({ blocked, groupPartial });
      expect(honestAssessmentView(row(a)).honest).toMatchObject({ version: 'seller-honest-v2', reasons: a.reasons, notes: a.notes, links: { blocked, groupPartial } });
    }
    const open = make({ blocked: 'unavailable', groupPartial: true });
    unreadable(row({ ...open, links: { ...open.links, blocked: SECRET } }));
    const a = make({ blocked: 'linked_to_blocked', groupPartial: false });
    for (const over of [{ links: undefined }, { links: { ...a.links, blocked: 'none' } }, { links: { ...a.links, groupPartial: 'x' } }, { links: { blocked: SECRET, groupPartial: true } }, { reasons: v1.reasons }, { version: 'seller-honest-v1' }, { version: 'seller-honest-v3' }]) unreadable(row({ ...a, ...over }));
  });

  it('v2 rows from before the links said whether every seller was read stay readable; one that says so must fit', () => {
    const claims = { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true };
    const duplicates = { status: 'done', count: 0, weakCount: 0, more: false, sellers: [] };
    const whole = { blocked: 'near_blocked', groupPartial: false, notCompared: false, missing: false, at: AT };
    const a = { ...honestDecisionV2({ checks: [], isCompany: true, links: whole }), at: AT, claims, checks: [], duplicates };
    expect(honestAssessmentView(row(a)).honest).toMatchObject({ version: 'seller-honest-v2', links: { blocked: 'near_blocked' } });
    expect(honestAssessmentView(row({ ...a, links: { blocked: 'near_blocked', groupPartial: false } })).honest).toMatchObject({ links: { blocked: 'near_blocked' } });
    unreadable(row({ ...a, links: { blocked: 'near_blocked' } }));
    unreadable(row({ ...a, links: { ...a.links, blocked: 'none' } }));
  });

  it('limits: the lists as long as they are made, a seller id that is too long is left out and said to be', async () => {
    const twins = (n) => Array.from({ length: n }, (_, i) => twin(`SLR-T${i}`));
    for (const [n, count, shown, more] of [[20, 20, 20, false], [21, 21, 20, false], [100, 100, 20, false], [101, 100, 20, true]]) {
      const { duplicates } = honestAssessmentView(row(await stored(twins(n)))).honest;
      expect([duplicates.count, duplicates.sellers.length, duplicates.more]).toEqual([count, shown, more]);
    }
    const ids = honestAssessmentView(row(await stored([twin('x'.repeat(100)), twin('x'.repeat(101))]))).honest.duplicates.sellers.map(d => d.sellerId);
    expect(ids).toEqual(['x'.repeat(100), null]);
    const a = await stored(twins(21));
    const seller = a.duplicates.sellers[0];
    for (const d of [{ sellers: [...a.duplicates.sellers, seller] }, { count: 101 }, { count: 22.5 }, { count: 22, sellers: a.duplicates.sellers.slice(1) }, { more: true }, { status: 'unavailable' },
      ...[{ kinds: [] }, { kinds: [], weak: true }, { kinds: ['email', 'email'] }, { weak: true }, { kinds: ['businessName'] }, { sellerId: '' }].map(over => ({ sellers: [{ ...seller, ...over }, ...a.duplicates.sellers.slice(1)] }))]) unreadable(row({ ...a, duplicates: { ...a.duplicates, ...d } }));
    unreadable(row({ ...a, checks: Array.from({ length: 201 }, () => a.checks[0]) }));
  });
});

describe('genuine rows are always readable', () => {
  const plans = [3, 7, 11, 42].map(seed => ({ seed, plan: planSellers({ seed, count: 100 }) }));
  /** Read back as jsonb gives it: the keys of every object in another order. */
  const fromDb = (v) => (Array.isArray(v) ? v.map(fromDb) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort((a, b) => a.length - b.length || (a < b ? -1 : 1)).map(k => [k, fromDb(v[k])])) : v);
  const readBack = (assessment) => {
    const v = honestAssessmentView(row(fromDb(JSON.parse(JSON.stringify(assessment)))));
    expect(v).not.toHaveProperty('unreadable');
    for (const field of ['action', 'at', 'version', 'simulated', 'reasons', 'missing', 'contradicted', 'notes', 'claims']) expect(v.honest[field]).toEqual(assessment[field]);
    expect(v.honest.checks).toHaveLength(assessment.checks.length);
    return v.honest;
  };

  it('from assessSeller, with the answers that the tools give today', async () => {
    const seen = new Set();
    const screening = (names, score) => ({ success: true, data: { ...names, sanctionsMatch: score >= 0.85, matches: score >= 0.85 ? [{ score }] : [], source: 'ofac-local', screenedAt: AT }, provenance: { list: { size: 19000, downloadedAt: AT }, latinTopScore: score } });
    for (const { plan } of plans) {
      for (const [i, { sellerData: d }] of plan.sellers.entries()) {
        const sellerData = { ...d, ...(i % 3 === 0 && { businessType: 'individual' }), ...(i % 4 === 0 && { kycVerified: true }) };
        const call = (source, result) => ({ source, ...result });
        const evidence = [
          call('verify_identity', i % 4 === 0 ? { success: true, data: { verified: true, source: 'pre-qualified' } } : await verifyIdentityDeterministic(d)), call('verify_bank_account', await verifyBankAccountFree(d)),
          call('screen_watchlist', screening({ businessName: d.businessName }, [0.2, 0.9, 1, 0.3][i % 4])),
          call('check_ip_reputation', { success: true, data: { ipAddress: d.ipAddress, source: 'ip-api', checkedAt: AT }, provenance: { asAnswered: { proxy: false, hosting: i % 2 === 0 } } }),
          call('check_financial_history', { success: true, data: { source: 'deterministic-model' } }), call('verify_email', { success: i % 2 === 0 }),
          call('verify_business', { success: true, data: { source: 'opencorporates', verifiedAt: AT }, provenance: { asAnswered: { companyNumber: d.businessRegistrationNumber, jurisdiction: d.country, status: ['Active', 'Dissolved', null][i % 3] } } }), call('verify_business', { success: i % 5 === 0 }),
        ].slice(i % 7);
        const assessment = await assessSeller({ sellerData, evidence, now: () => Date.parse(AT), screenPerson: async (name) => screening({ name }, [0.1, 0.2, 0.9, 1, 0.4][i % 5]), findDuplicates: async () => plan.sellers.map(({ sellerData: o }) => ({ seller_id: o.sellerId, email: o.email, phone: o.phone, taxId: o.taxId, businessName: o.businessName })) });
        const honest = readBack(assessment);
        for (const c of honest.checks) seen.add(`${c.outcome}/${c.reason}`);
        seen.add(`company ${honest.claims.isCompany}`).add(`simulated ${honest.simulated}`);
      }
    }
    expect([...seen]).toEqual(expect.arrayContaining(['company true', 'company false', 'simulated true', 'simulated false', 'unknown/weak_match', 'contradicted/list_match', 'contradicted/hosting_network', 'unknown/claim_only', 'unknown/format_only', 'unknown/not_run', 'unknown/simulated_source', 'confirmed/registered', 'contradicted/register_inactive']));
  });

  it('with the results of the simulated provider', () => {
    const actions = new Set();
    for (const { seed, plan } of plans) for (const variant of ['present', 'optimistic']) {
      const provider = createSimulatedProvider({ plan, seed, variant });
      for (const { sellerData, truth: { isCompany } } of plan.sellers) {
        const checks = CHECKS.map(c => provider.check(c, sellerData.sellerId, plan.runId));
        const { required: _required, ...decision } = honestDecision({ checks, isCompany });
        const claims = { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany };
        actions.add(readBack({ ...decision, at: AT, claims, checks, duplicates: { status: 'done', count: 0, weakCount: 0, more: false, sellers: [] } }).action);
      }
    }
    expect([...actions].sort()).toEqual(['APPROVE', 'REVIEW']);
  });

  it('from before: "not provided" for a bank check whose call lacked the numbers', () => {
    const checks = [...CHECKS.filter(c => c !== 'bank').map(c => unknownResult(c, 'not_run')), unknownResult('bank', 'not_provided', { source: 'aba-checksum', checkedAt: AT })];
    const { required: _required, ...decision } = honestDecision({ checks, isCompany: true });
    const honest = readBack({ ...decision, at: AT, claims: { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true }, checks, duplicates: { status: 'done', count: 0, weakCount: 0, more: false, sellers: [] } });
    expect(honest.missing).toContainEqual({ check: 'bank', reason: 'not_provided' });
  });

  it('two results for one check: the worse one decided', () => {
    const checks = [...CHECKS.map(c => unknownResult(c, 'not_run')), unknownResult('bank', 'unavailable'), unknownResult('bank', 'format_only', { source: 'aba-checksum' })];
    const { required: _required, ...decision } = honestDecision({ checks, isCompany: true });
    expect(readBack({ ...decision, at: AT, claims: { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true }, checks, duplicates: { status: 'done', count: 0, weakCount: 0, more: false, sellers: [] } }).missing).toHaveLength(4);
  });
});
