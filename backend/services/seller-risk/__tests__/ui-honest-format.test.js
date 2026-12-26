// seller plan S1 Task 6: the words of the honest assessment on the seller page.
import { describe, it, expect } from 'vitest';
import { BASES, CHECKS, OUTCOMES } from '../checks/result.js';
import { REASON_TEXTS } from '../decision.js';
import { SELLER_STATUSES } from '../view.js';
import * as f from '../../../../src/components/seller-risk/honestAssessmentFormat.js';

describe('honestAssessmentFormat', () => {
  it('has words for every code of the backend', () => {
    expect(f.REASON_TEXT).toEqual(REASON_TEXTS);
    expect(Object.keys(f.CHECK_TEXT).sort()).toEqual([...CHECKS].sort());
    expect(Object.keys(f.BASIS_TEXT).sort()).toEqual([...BASES].sort());
    expect(Object.keys(f.OUTCOME_TEXT).sort()).toEqual([...OUTCOMES].sort());
    expect(Object.keys(f.OUTCOME_CLASS).sort()).toEqual([...OUTCOMES].sort());
  });
  it('tells the outcomes apart by words, and a contradiction is neither red nor called fraud', () => {
    expect(new Set(Object.values(f.OUTCOME_TEXT)).size).toBe(3);
    expect(f.OUTCOME_CLASS.contradicted).not.toMatch(/red/);
    expect(f.OUTCOMES_NOTE).toMatch(/Contradicted.*not proof of fraud/);
  });
  it('the notes, word for word: each says what the page may not claim', () => {
    expect(f.EFFECT_NOTE).toBe('The honest assessment is only recorded and has changed nothing. The onboarding decision set the status then; the status may have changed since.');
    expect(f.NO_ASSESSMENT).toBe('No honest assessment is recorded. Either the seller was assessed before honest checks existed, or recording failed.');
    expect(f.NO_DECISION).toBe('No onboarding decision is recorded for this seller, and no honest assessment either.');
    expect(f.UNREADABLE).toBe('An honest assessment is stored for this seller, but it could not be read. That says nothing for or against the seller.');
    expect(f.NOT_STORED).toBe('This seller is not stored, so there is no onboarding decision to show.');
    expect(f.ALL_CONFIRMED).toBe('Every needed check could confirm the seller.');
    expect(f.SIMULATED_NOTE).toBe('This assessment rests on simulated results. It says nothing about a real seller.');
    expect(f.OUTCOMES_NOTE).toBe('Confirmed: a source outside the application agrees. Contradicted: something does not fit and a person should look at it; that is not proof of fraud. Unknown: nobody could say, which counts neither for nor against the seller.');
    expect(f.CLAIMS_NOTE).toBe('These statements came with the application. None of them counts as a confirmation.');
    expect(f.NO_PROOF).toBe('This is no proof that the sellers belong together or did anything wrong: families, accountants and shared offices use the same details.');
  });
  it('the status has words for every status of the view', () => {
    expect(Object.keys(f.STATUS_TEXT).sort()).toEqual([...SELLER_STATUSES, 'unknown'].sort());
    expect([f.statusText('ACTIVE'), f.statusText('unknown'), f.statusText('odd')]).toEqual(['Active', 'Unknown', 'Unknown']);
  });
  it('both decisions', () => {
    expect([f.presentText('APPROVE'), f.presentText('REVIEW'), f.presentText('REJECT'), f.presentText(null)]).toEqual(['Approved', 'Sent to a person', 'Rejected', 'No decision recorded']);
    expect([f.honestText('APPROVE'), f.honestText('REVIEW')]).toEqual(['Would be approved', 'Would go to a person']);
  });
  it('why and what it rests on', () => {
    expect(f.whyText({ reason: 'not_configured' })).toBe('Is not set up');
    expect(f.whyText({ reason: 'new_code' })).toBe('new code');
    expect(f.basisText({ basis: 'none' })).toBe('nothing');
    expect(f.basisText({ basis: 'other' })).toBe('other');
  });
  it('claims: only what was stated', () => {
    const none = { kycVerified: false, bankVerified: false, preQualified: false, idVerification: false, isCompany: true };
    expect(f.claimLines(none)).toEqual([]);
    expect(f.claimLines({ ...none, bankVerified: true, idVerification: true })).toEqual(['Stated: the bank account was already verified.', 'Stated: the ID document passed a check.']);
    expect(f.companyText(none)).toMatch(/as a company/);
    expect(f.companyText({ ...none, isCompany: false })).toMatch(/sole trader.*not needed/);
  });
  it('duplicates', () => {
    const d = (over) => ({ status: 'done', count: 0, more: false, sellers: [], ...over });
    const s = { sellerId: 'A', kinds: ['email'], weak: false };
    expect(f.duplicatesText(d({ status: 'unavailable' }))).toMatch(/could not be completed.*does not mean/);
    expect(f.duplicatesText(d())).toBe('No other sellers with the same e-mail address, phone number, tax id or business name were found.');
    expect(f.duplicatesText(d({ count: 1, sellers: [s] }))).toBe('1 other seller with the same e-mail address, phone number, tax id or business name.');
    expect(f.duplicatesText(d({ count: 30, sellers: [s, s] }))).toMatch(/^30 other sellers with .* The first 2 are listed\.$/);
    expect(f.duplicatesText(d({ count: 100, more: true, sellers: [s] }))).toMatch(/^More than 100 other sellers/);
    expect(f.sharedText({ kinds: ['email', 'phone', 'taxId'], weak: false })).toBe('same e-mail address, phone number and tax id');
    expect(f.sharedText({ kinds: ['businessName'], weak: true })).toBe('same business name only, which many firms share');
    expect(f.sellerHref('A B/&?')).toBe('/risk-profiles?seller=A%20B%2F%26%3F');
  });
});
