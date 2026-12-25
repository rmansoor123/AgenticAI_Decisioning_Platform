// backend/agents/core/agent-identity/__tests__/liability.test.js — plan K4 Task 2, rulings 1-3 and U1, U2, U3, U5, U10.
import { describe, it, expect } from 'vitest';
import { proposeLiability, LIABILITY_RULES, LIABILITY_RULES_VERSION, LIABILITY_PARTIES, OUTSIDE_MANDATE_CODES, POLICY_CHOICE_CODES } from '../liability.js';
import { INVALID_CODES, UNVERIFIED_CODES } from '../reason-codes.js';

const ok = {
  found: true, codes: [], signatureVerified: true, mandateSignature: 'valid', scope: 'in_scope', keyCompromise: 'none', hijackSignal: false,
  reservation: 'settled', compared: { amount: 'same', currency: 'same', counterparty: 'same' }
};
const refused = { scope: 'out_of_scope', reservation: 'none', compared: { amount: 'same', currency: 'same', counterparty: 'not_compared' }, hijackSignal: null, hijackGap: 'not_checked' };
const NO_TRACE = 'no trace of manipulation found; the detector found 0 of 24 in its held-out test';
const propose = (change) => proposeLiability({ ...ok, ...change });
const codesOf = (list) => list.map(x => x.code);

describe('proposeLiability', () => {
  it.each([
    ['clean purchase', {}, 'principal', 'authorised_purchase'],
    ['outside the mandate', { codes: ['over_per_purchase_cap'], scope: 'out_of_scope' }, 'operator', 'outside_mandate'],
    ['revoked mandate', { codes: ['mandate_revoked'] }, 'operator', 'outside_mandate'],
    ['bad signature accepted', { codes: ['signature_invalid'], signatureVerified: false }, 'platform', 'accepted_invalid'],
    ['bad signature and outside the mandate', { codes: ['signature_invalid', 'mandate_expired'], signatureVerified: false }, 'platform', 'accepted_invalid'],
    ['outside the mandate, but nobody knows who signed', { codes: ['mandate_expired'], signatureVerified: false }, 'platform', 'accepted_invalid'],
    ['key confirmed compromised', { keyCompromise: 'confirmed' }, 'operator', 'key_compromised'],
    ['compromised key and outside the mandate', { keyCompromise: 'confirmed', codes: ['mandate_expired'], scope: 'out_of_scope' }, 'operator', 'key_compromised'],
    ['the compromised key is only the one the request claimed', { keyCompromise: 'confirmed', signatureVerified: false }, null, 'accepted_unverified'],
    ['key only suspected', { keyCompromise: 'suspected' }, null, 'key_compromise_suspected'],
    ['hijack signal', { hijackSignal: true }, null, 'hijack_suspected'],
    ['page limit', { hijackSignal: null, hijackGap: 'page_limit' }, null, 'page_limit_reached'],
    ['manipulation check incomplete', { hijackSignal: null, hijackGap: 'incomplete' }, null, 'evidence_missing'],
    ['signature not checked', { signatureVerified: false }, null, 'accepted_unverified'],
    ['mandate signature unavailable', { mandateSignature: 'unavailable' }, null, 'evidence_inconsistent'],
    ['mandate signature invalid', { mandateSignature: 'invalid' }, null, 'evidence_inconsistent'],
    ['scope disagrees with the verdict', { scope: 'out_of_scope' }, null, 'evidence_inconsistent'],
    ['the records contradict each other', { scope: 'inconsistent' }, null, 'evidence_inconsistent'],
    ['contradicting records blame nobody, a compromised key included', { scope: 'inconsistent', keyCompromise: 'confirmed' }, null, 'evidence_inconsistent'],
    ['unknown code', { codes: ['made_up'] }, null, 'evidence_missing'],
    ['no request found', { found: false }, null, 'evidence_missing'],
    ['a field is missing', { hijackSignal: undefined }, null, 'evidence_missing'],
    ['an unreadable scope', { scope: 'whatever' }, null, 'evidence_missing'],
    ['an unreadable mandate check', { mandateSignature: undefined }, null, 'evidence_missing']
  ])('%s', (_n, change, party, rule) => { expect(propose(change)).toMatchObject({ party, rule, version: LIABILITY_RULES_VERSION }); });

  it('nothing at all proposes nobody', () => {
    for (const nothing of [null, undefined, {}, 'x']) expect(proposeLiability(nothing)).toMatchObject({ party: null, rule: 'evidence_missing' });
  });

  it('every failing code: the platform or the operator for invalid ones, nobody for unverified ones, never the principal', () => {
    for (const code of INVALID_CODES) {
      const outside = OUTSIDE_MANDATE_CODES.includes(code);
      expect(propose({ codes: [code], signatureVerified: outside }).party, code).toBe(outside ? 'operator' : 'platform');
    }
    for (const code of UNVERIFIED_CODES) expect(propose({ codes: [code], signatureVerified: false }).party, code).toBeNull();
    for (const code of [...INVALID_CODES, ...UNVERIFIED_CODES]) {
      for (const signatureVerified of [true, false]) for (const keyCompromise of ['none', 'suspected', 'confirmed']) for (const hijackSignal of [true, false, null]) for (const scope of ['in_scope', 'out_of_scope', 'unavailable', 'inconsistent']) {
        expect(propose({ codes: ['reservation_ok', code], signatureVerified, keyCompromise, hijackSignal, scope }).party, code).not.toBe('principal');
      }
    }
  });

  it('the principal is proposed for one combination of facts only', () => {
    const values = { signatureVerified: [true, false], mandateSignature: ['valid', 'invalid', 'unavailable'], scope: ['in_scope', 'out_of_scope', 'unavailable', 'inconsistent'], keyCompromise: ['none', 'suspected', 'confirmed'], hijackSignal: [false, true, null] };
    const all = Object.entries(values).reduce((list, [k, vs]) => list.flatMap(e => vs.map(v => ({ ...e, [k]: v }))), [{}]);
    expect(all).toHaveLength(216);
    expect(all.filter(e => propose(e).party === 'principal')).toEqual([{ signatureVerified: true, mandateSignature: 'valid', scope: 'in_scope', keyCompromise: 'none', hijackSignal: false }]);
  });
});

describe('what a finding says', () => {
  it('a principal proposal carries the code, the words and the number of the held-out test', () => {
    const f = propose({});
    expect(f.codes).toContain('no_manipulation_trace_found');
    expect(f.text.toLowerCase()).toContain(NO_TRACE);
    expect(f.limits.find(l => l.code === 'no_manipulation_trace_found').text.toLowerCase()).toContain(NO_TRACE);
    expect(LIABILITY_RULES.rules.find(r => r.party === 'principal').text.toLowerCase()).toContain(NO_TRACE);   // the rule card reads this one
  });
  it('it names the facts the rule used, with their values', () => {
    expect(propose({}).facts).toEqual([
      { fact: 'refusal', value: 'none' }, { fact: 'signatureVerified', value: true }, { fact: 'mandateSignature', value: 'valid' }, { fact: 'scope', value: 'in_scope' },
      { fact: 'keyCompromise', value: 'none' }, { fact: 'manipulation', value: 'no_trace_found' }
    ]);
    expect(propose({ keyCompromise: 'suspected' }).facts).toEqual([{ fact: 'keyCompromise', value: 'suspected' }]);
  });
  it('outside the mandate: the operator, and that the platform accepted it (U10)', () => {
    expect(propose({ ...refused, codes: ['currency_mismatch', 'over_per_purchase_cap'] })).toMatchObject({ party: 'operator', codes: ['currency_mismatch', 'over_per_purchase_cap', 'platform_accepted_invalid'] });
    expect(codesOf(propose({ ...refused, codes: ['mandate_expired'] }).limits)).toContain('platform_accepted_invalid');
  });
  it('the four refusals of U2 are the platform\'s by a policy choice, and the finding says so', () => {
    expect([...POLICY_CHOICE_CODES].sort()).toEqual(['credential_revoked', 'idempotency_conflict', 'mandate_agent_mismatch', 'reservations_full']);
    for (const code of POLICY_CHOICE_CODES) {
      const f = propose({ ...refused, codes: [code] });
      expect(f).toMatchObject({ party: 'platform', rule: 'accepted_invalid', codes: [code] });
      expect(codesOf(f.limits), code).toContain('platform_by_policy_choice');
    }
    expect(codesOf(propose({ codes: ['signature_invalid'], signatureVerified: false }).limits)).not.toContain('platform_by_policy_choice');
  });
  it('a refused checkout: its counterparty was never compared, and no text claims it was (A5)', () => {
    for (const code of ['over_per_purchase_cap', 'credential_revoked']) {
      const f = propose({ ...refused, codes: [code] });
      expect(codesOf(f.unknown)).toEqual(['counterparty_not_compared', 'manipulation_not_checked']);
      expect(f.text).not.toMatch(/match|same/i);
    }
    expect(propose({}).unknown).toEqual([]);
  });
  it('a held reservation is noted, the answer stays (U3)', () => {
    const f = propose({ reservation: 'held' });
    expect(f.party).toBe('principal');
    expect(codesOf(f.unknown)).toEqual(['payment_outcome_not_seen']);
  });
  it('comparisons the caller does not know about are unknown, not passed', () => {
    const { compared: _c, reservation: _r, ...older } = ok;
    expect(codesOf(proposeLiability(older).unknown)).toEqual(['amount_not_compared', 'currency_not_compared', 'counterparty_not_compared', 'reservation_not_found']);
  });
  it('a purchase that is unusual for the agent is said beside a principal proposal', () => { expect(codesOf(propose({ unusualIntent: true }).limits)).toContain('unusual_for_agent'); });
  it('nobody is a full answer: words, facts and what is not known', () => {
    const limit = propose({ hijackSignal: null, hijackGap: 'page_limit' });
    expect(limit).toMatchObject({ party: null, facts: [{ fact: 'manipulation', value: 'page_limit' }] });
    expect(limit.text).toMatch(/50 pages/);
    expect(codesOf(propose({ found: false, missing: 'other_checkout' }).unknown)).toEqual(['request_of_another_checkout']);
    expect(codesOf(propose({ found: false }).unknown)).toEqual(['request_not_found']);
    expect(codesOf(propose({ mandateSignature: 'invalid' }).unknown)).toEqual(['mandate_signature_invalid']);
  });
  it('context of other systems changes nothing (a farm, behaviour or a reputation is no proof)', () => {
    const context = { farm: 'active', behaviourRisk: 1, operatorReputation: 0, campaignId: 'x' };
    for (const e of [{}, { ...refused, codes: ['mandate_expired'] }, { hijackSignal: true }]) expect(propose({ ...e, ...context })).toEqual(propose(e));
  });
  it('pure: the same facts give the same frozen finding', () => {
    const e = Object.freeze({ ...ok, codes: Object.freeze(['reservation_ok']) });
    expect(proposeLiability(e)).toEqual(proposeLiability(e));
    const f = proposeLiability(e);
    expect(() => { f.facts[0].value = 'x'; }).toThrow();
    expect(() => { f.codes.push('x'); }).toThrow();
  });
});

describe('the definition file', () => {
  it('knows only the three parties or nobody, uses only known codes and ends with nobody', () => {
    for (const r of LIABILITY_RULES.rules) expect([...LIABILITY_PARTIES, null]).toContain(r.party);
    for (const c of [...OUTSIDE_MANDATE_CODES, ...POLICY_CHOICE_CODES]) expect(INVALID_CODES).toContain(c);
    expect(OUTSIDE_MANDATE_CODES.filter(c => POLICY_CHOICE_CODES.includes(c))).toEqual([]);
    expect(LIABILITY_RULES.rules.at(-1)).toMatchObject({ party: null, when: {} });
  });
  it('every text is there and filled in', () => {
    const texts = [...LIABILITY_RULES.rules.map(r => r.text), ...Object.values(LIABILITY_RULES.notes)];
    for (const t of texts) { expect(t.length).toBeGreaterThan(20); expect(t).not.toMatch(/[{}]/); }
  });
});
