// seller plan S1 Task 6: the section as it runs on the seller page: what is asked of the server, what is said in each state, and that a
// link to another seller opens that seller.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { mount, stubServer, stubStorage, words } from '../../../__tests__/helpers/mini-dom.js';
import { honestAssessmentView } from '../view.js';
import { checkResult, unknownResult } from '../checks/result.js';
import { honestDecision } from '../decision.js';

vi.mock('recharts', () => Object.fromEntries(['LineChart', 'Line', 'XAxis', 'YAxis', 'CartesianGrid', 'Tooltip', 'ResponsiveContainer'].map(n => [n, () => null])));
const { MemoryRouter } = await import('react-router-dom');
const { default: HonestAssessment } = await import('../../../../src/components/seller-risk/HonestAssessment.jsx');
const { default: SellerRiskProfile } = await import('../../../../src/pages/SellerRiskProfile.jsx');

const AT = '2026-12-25T12:00:00.000Z';
const PRESENT = { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT };
const CLAIMS = { kycVerified: true, bankVerified: false, preQualified: false, idVerification: false, isCompany: true };
const NONE = { status: 'done', count: 0, weakCount: 0, more: false, sellers: [] };
const FACTS = { ownershipMatch: true, listLoaded: true, personScreened: true, statusKnown: true };
const said = (check, outcome, reason, over = {}) => checkResult({ check, outcome, reason, basis: 'provider', source: 'some-provider', simulated: false, checkedAt: AT, facts: FACTS, ...over });
const view = (checks, over = {}) => honestAssessmentView({ onboardingRiskAssessment: PRESENT, honestAssessment: { ...honestDecision({ checks, isCompany: true }), at: AT, claims: CLAIMS, checks, duplicates: NONE, ...over } });
const MIXED = [unknownResult('identity', 'format_only', { source: 'format-validation' }), said('business', 'confirmed', 'registered'), said('sanctions', 'contradicted', 'list_match', { basis: 'public_list', source: 'ofac-local' }), unknownResult('bank', 'not_run')];
const PATH = '/api/onboarding/sellers/SLR-1/honest-assessment';

let page; let server; let answer;
beforeEach(() => { stubStorage({}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(async () => { await page?.unmount(); page = null; server?.restore(); vi.restoreAllMocks(); });
const router = (element, at = '/risk-profiles') => React.createElement(MemoryRouter, { initialEntries: [at] }, element);
const open = async (data, sellerId = 'SLR-1') => { answer = () => data; server = stubServer((p) => answer(p)); page = await mount(router(React.createElement(HonestAssessment, { sellerId }))); return page.text(); };
const rows = () => page.root.all(n => n.localName === 'tr').map(words);
const links = () => page.root.all(n => n.localName === 'a').map(a => [words(a), a.getAttribute('href')]);

describe('the section', () => {
  it('asks once, for this seller, by reading only', async () => {
    await open(view(MIXED), 'SLR 1/x');
    expect(server.calls.map(c => [c.method, c.path])).toEqual([['GET', '/api/onboarding/sellers/SLR%201%2Fx/honest-assessment']]);
  });
  it('both decisions side by side, and that only one has an effect', async () => {
    const t = await open(view(MIXED));
    expect(t).toMatch(/Today's decision Approved Risk score 20 of 100/);
    expect(t).toMatch(/Honest decision Would go to a person/);
    expect(t).toContain("Only today's decision has an effect.");
    expect(t).toMatch(/sanctions list screening found a possible match; this is not proof/);
    expect(t).not.toMatch(/simulated/i);
  });
  it('a table with one row per check: outcome in words, basis, why and when', async () => {
    await open(view(MIXED));
    expect(rows()).toEqual([
      'Check Outcome Rests on Why When (UTC)',
      'Identity Unknown how the details are written · format-validation Only looked at how the number is written —',
      'Business register Confirmed an outside provider · some-provider Found the business in a register 2026-12-25 12:00:00',
      'Sanctions lists Contradicted a public list · ofac-local Found a possible match on a list 2026-12-25 12:00:00',
      'Bank account Unknown nothing Has not been run —'
    ]);
    expect(page.root.all(n => n.localName === 'th' && n.getAttribute('scope') === 'row')).toHaveLength(4);
    expect(page.root.all(n => n.localName === 'caption')).toHaveLength(1);
    expect(page.text()).toMatch(/not proof of fraud/);
  });
  it('what was only stated', async () => {
    expect(await open(view(MIXED))).toMatch(/Only stated, not checked.*The identity was already verified\./);
    await page.unmount(); server.restore();
    expect(await open(view(MIXED, { claims: { ...CLAIMS, kycVerified: false } }))).toContain('No verification was stated.');
  });
  it('other sellers: a link to each, what is shared, and that it is no proof', async () => {
    const t = await open(view(MIXED, { duplicates: { ...NONE, count: 2, weakCount: 1, sellers: [{ sellerId: 'SLR-2', kinds: ['email', 'phone'], weak: false }, { sellerId: 'S&3', kinds: ['businessName'], weak: true }] } }));
    expect(t).toContain('2 other sellers with the same e-mail address, phone number, tax id or business name.');
    expect(t).toMatch(/SLR-2: same e-mail address and phone number/);
    expect(t).toMatch(/This is no proof/);
    expect(links()).toEqual([['SLR-2', '/risk-profiles?seller=SLR-2'], ['S&3', '/risk-profiles?seller=S%263']]);
  });
  it('no others found, or the search failed: no word of proof', async () => {
    expect(await open(view(MIXED, { duplicates: { ...NONE, status: 'unavailable' } }))).toMatch(/could not be completed/);
    expect(page.text()).not.toMatch(/This is no proof/);
  });
  it('simulated results are marked, in the head and in their rows', async () => {
    const sim = { source: 'seller-simulator', simulated: true };
    const t = await open(view([said('identity', 'confirmed', 'verified', sim), said('business', 'confirmed', 'registered', sim), said('sanctions', 'confirmed', 'not_listed', sim), said('bank', 'confirmed', 'verified')]));
    expect(t).toMatch(/Would be approved/);
    expect(t).toMatch(/Every needed check could confirm the seller/);
    expect(t).toMatch(/rests on simulated results/);
    expect(rows().filter(r => /simulated$|simulated /.test(r))).toHaveLength(3);
  });
});

describe('without an assessment', () => {
  it('a seller from before', async () => {
    const t = await open({ present: PRESENT, honest: null });
    expect(t).toContain('This seller was assessed before honest checks existed.');
    expect(t).toContain('Approved'); expect(rows()).toEqual([]);
  });
  it('a seller without any decision is not said to be assessed', async () => {
    const t = await open({ present: { decision: null, riskScore: null, evaluatedAt: null }, honest: null });
    expect(t).toContain('No onboarding decision is recorded for this seller'); expect(t).not.toMatch(/was assessed before|Risk score/);
  });
  it('one that cannot be read', async () => {
    expect(await open({ present: PRESENT, honest: null, unreadable: true })).toMatch(/could not be read.*nothing for or against/);
    expect(page.text()).not.toMatch(/before honest checks/);
  });
  it('loading, then an error with a retry that helps', async () => {
    let release; await open(new Promise(r => { release = r; }));
    expect(page.text()).toContain('Loading…');
    await page.act(() => release({ status: 500, error: 'The seller could not be read.' }));
    expect(words(page.find('alert')[0])).toContain('The seller could not be read.');
    answer = () => ({ present: PRESENT, honest: null });
    await page.click('Retry');
    expect(page.find('alert')).toEqual([]); expect(page.text()).toContain('before honest checks');
  });
});

describe('on the seller page', () => {
  const profile = (sellerId) => ({ sellerId, businessName: `Firm ${sellerId}`, tier: 'LOW', compositeScore: 1, domainScores: {} });
  const two = view(MIXED, { duplicates: { ...NONE, count: 1, sellers: [{ sellerId: 'SLR-2', kinds: ['email'], weak: false }] } });
  const start = async (at, over = {}) => {
    server = stubServer((p) => {
      if (p in over) return over[p];
      if (p === '/api/risk-profile/stats') return { totalProfiles: 1, byTier: {} };
      if (p.startsWith('/api/risk-profile/high-risk')) return [profile('SLR-1')];
      if (/\/(history|events)$/.test(p)) return [];
      if (p === PATH) return two;
      if (p.endsWith('/honest-assessment')) return { present: PRESENT, honest: null };
      return profile(decodeURIComponent(p.split('/').at(-1)));
    });
    page = await mount(router(React.createElement(SellerRiskProfile), at));
  };
  const heading = () => words(page.root.all(n => n.localName === 'h1')[0]);
  it('View opens the seller with the section, Back returns to the list', async () => {
    await start(); await page.click('View');
    expect(heading()).toBe('Firm SLR-1'); expect(page.text()).toContain('Honest decision');
    expect(document.activeElement.localName).toBe('h1');
    await page.click('Back to the list'); expect(heading()).toBe('Seller Risk Profiles');
  });
  it('a link opens the seller it names', async () => {
    await start('/risk-profiles?seller=SLR-2');
    expect(heading()).toBe('Firm SLR-2'); expect(page.text()).toContain('before honest checks');
  });
  it('a seller without a risk profile: says so and still shows the section', async () => {
    await start('/risk-profiles?seller=SLR-1', { '/api/risk-profile/SLR-1': { status: 404, error: 'Risk profile not found' } });
    expect(page.text()).toMatch(/No risk profile is stored for this seller/); expect(page.text()).toContain('Honest decision');
    await page.click('Back to the list'); expect(heading()).toBe('Seller Risk Profiles');
  });
  it('a profile that could not be loaded can be asked for again', async () => {
    const over = { '/api/risk-profile/SLR-1': new Error('down') };
    await start('/risk-profiles?seller=SLR-1', over);
    expect(words(page.find('alert')[0])).toContain('The risk profile could not be loaded.');
    delete over['/api/risk-profile/SLR-1'];
    await page.click('Retry'); expect(heading()).toBe('Firm SLR-1');
  });
  it('a late answer about the seller before does not replace the one on screen', async () => {
    let release;
    await start('/risk-profiles', { '/api/risk-profile/SLR-1': new Promise(r => { release = r; }), '/api/risk-profile/high-risk?tier=MEDIUM&limit=50': [profile('SLR-1'), profile('SLR-2')] });
    const view = (id) => page.click('View', page.root.all(n => n.localName === 'tr' && words(n).startsWith(id) && words(n).endsWith('View'))[0]);
    await view('SLR-1'); expect(page.text()).toContain('Loading the seller');
    await page.click('Back to the list'); await view('SLR-2');
    expect(heading()).toBe('Firm SLR-2');
    await page.act(() => release(profile('SLR-1')));
    expect(heading()).toBe('Firm SLR-2');
  });
});
