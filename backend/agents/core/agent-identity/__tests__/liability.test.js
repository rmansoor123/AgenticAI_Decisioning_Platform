// backend/agents/core/agent-identity/__tests__/liability.test.js — plan K4 Task 2, rulings 1-3 and U1-U5, U10, U16-U20.
import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { proposeLiability, proposeWith, LIABILITY_RULES, LIABILITY_RULES_VERSION, LIABILITY_PARTIES, OUTSIDE_MANDATE_CODES, POLICY_CHOICE_CODES } from '../liability.js';
import { INVALID_CODES, UNVERIFIED_CODES } from '../reason-codes.js';

const ok = {
  found: true, codes: [], signatureVerified: true, mandateSignature: 'valid', scope: 'in_scope', keyCompromise: 'none', hijackSignal: false,
  reservation: 'settled', compared: { amount: 'same', currency: 'same', counterparty: 'same', account: 'same' }
};
const refused = { scope: 'out_of_scope', reservation: 'none', compared: { amount: 'same', currency: 'same', counterparty: 'not_compared', account: 'same' }, hijackSignal: null, hijackGap: 'not_checked' };
const NO_TRACE = 'no trace of manipulation found; the detector kya-hijack-v2 found 0 of 24 in its held-out test';
const propose = (change) => proposeLiability({ ...ok, ...change });
const codesOf = (list) => list.map(x => x.code);

describe('proposeLiability', () => {
  it.each([
    ['clean purchase: no fault found, and nobody is blamed for that (U34)', {}, null, 'authorised_purchase'],
    ['outside the mandate', { ...refused, codes: ['over_per_purchase_cap'] }, 'operator', 'outside_mandate'],
    ['revoked mandate', { ...refused, codes: ['mandate_revoked'] }, 'operator', 'outside_mandate'],
    ['outside the mandate, says the check; inside, say the records', { codes: ['mandate_revoked'] }, null, 'evidence_inconsistent'],
    ['outside the mandate, not confirmed by the records', { ...refused, codes: ['mandate_revoked'], scope: 'unavailable' }, null, 'evidence_inconsistent'],
    ['outside a mandate whose signature is invalid (U17)', { ...refused, codes: ['mandate_revoked'], mandateSignature: 'invalid' }, null, 'mandate_unverifiable'],
    ['outside a mandate whose signature could not be checked (U17)', { ...refused, codes: ['mandate_revoked'], mandateSignature: 'unavailable' }, null, 'mandate_unverifiable'],
    ['outside a mandate nobody says anything about (U17)', { ...refused, codes: ['mandate_revoked'], mandateSignature: undefined }, null, 'mandate_unverifiable'],
    ['outside the mandate with a suspected key (U19)', { ...refused, codes: ['mandate_expired'], keyCompromise: 'suspected' }, null, 'key_compromise_suspected'],
    ['outside the mandate with a key record that is no good', { ...refused, codes: ['mandate_expired'], keyCompromise: 'unknown' }, null, 'evidence_missing'],
    ['outside the mandate, and a part of the check did not run', { ...refused, codes: ['mandate_expired', 'dependency_unavailable'] }, null, 'accepted_unverified'],
    ['released, whatever else is said (U16)', { reservation: 'released' }, null, 'evidence_inconsistent'],
    ['released and a compromised key (U16)', { reservation: 'released', keyCompromise: 'confirmed' }, null, 'evidence_inconsistent'],
    ['a conflict the reader found', { conflicts: ['verdict_conflict'] }, null, 'evidence_inconsistent'],
    ['a conflict beside a failed check', { ...refused, codes: ['credential_revoked'], conflicts: ['verdict_conflict'] }, null, 'evidence_inconsistent'],
    ['a compromised key, but the reservation is gone', { reservation: 'missing', keyCompromise: 'confirmed' }, null, 'evidence_missing'],
    ['the reservation is gone', { reservation: 'missing' }, null, 'evidence_missing'],
    ['no reservation, but no refusal either', { reservation: 'none' }, null, 'evidence_missing'],
    ['bad signature accepted', { codes: ['signature_invalid'], signatureVerified: false }, 'platform', 'accepted_invalid'],
    ['bad signature and outside the mandate', { codes: ['signature_invalid', 'mandate_expired'], signatureVerified: false }, 'platform', 'accepted_invalid'],
    ['outside the mandate, but nobody knows who signed', { codes: ['mandate_expired'], signatureVerified: false }, 'platform', 'accepted_invalid'],
    ['key confirmed compromised', { keyCompromise: 'confirmed' }, 'operator', 'key_compromised'],
    ['compromised key and outside the mandate', { ...refused, keyCompromise: 'confirmed', codes: ['mandate_expired'] }, 'operator', 'key_compromised'],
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
    ['an unreadable mandate check', { mandateSignature: undefined }, null, 'evidence_inconsistent']
  ])('%s', (_n, change, party, rule) => { expect(propose(change)).toMatchObject({ party, rule, version: LIABILITY_RULES_VERSION }); });

  it('nothing at all proposes nobody', () => {
    for (const nothing of [null, undefined, {}, 'x']) expect(proposeLiability(nothing)).toMatchObject({ party: null, rule: 'evidence_missing' });
  });

  it('every failing code: the platform or the operator for invalid ones, nobody for unverified ones, never the principal', () => {
    for (const code of INVALID_CODES) {
      const outside = OUTSIDE_MANDATE_CODES.includes(code);
      expect(propose({ ...refused, codes: [code], signatureVerified: outside }).party, code).toBe(outside ? 'operator' : 'platform');
    }
    for (const code of UNVERIFIED_CODES) expect(propose({ codes: [code], signatureVerified: false }).party, code).toBeNull();
    for (const code of [...INVALID_CODES, ...UNVERIFIED_CODES]) {
      for (const signatureVerified of [true, false]) for (const keyCompromise of ['none', 'suspected', 'confirmed']) for (const hijackSignal of [true, false, null]) for (const scope of ['in_scope', 'out_of_scope', 'unavailable', 'inconsistent']) {
        expect(propose({ codes: ['reservation_ok', code], signatureVerified, keyCompromise, hijackSignal, scope }).party, code).not.toBe('principal');
      }
    }
  });

  it.each(['amount', 'currency', 'counterparty', 'account'])('another %s: the records contradict each other, first (U16, U20)', (k) => {
    for (const e of [{}, { keyCompromise: 'confirmed' }, { ...refused, codes: ['mandate_expired'] }, { ...refused, codes: ['credential_revoked'] }]) {
      const f = propose({ ...e, compared: { ...(e.compared ?? ok.compared), [k]: 'different' } });
      expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' });
      expect(codesOf(f.limits)).toContain(`${k}_differs`);
    }
  });
  it.each(['amount', 'currency', 'counterparty'])('%s not compared: no principal and no operator', (k) => {
    for (const v of ['not_compared', undefined]) for (const keyCompromise of ['none', 'confirmed']) expect(propose({ keyCompromise, compared: { ...ok.compared, [k]: v } })).toMatchObject({ party: null, rule: 'evidence_missing' });
    if (k !== 'counterparty') expect(propose({ ...refused, codes: ['mandate_expired'], compared: { ...refused.compared, [k]: 'not_compared' } }).party).toBeNull();
  });
  it('the principal is proposed for no combination of facts (U34); "no fault found" is said for one only', () => {
    const values = { signatureVerified: [true, false], mandateSignature: ['valid', 'invalid', 'unavailable'], scope: ['in_scope', 'out_of_scope', 'unavailable', 'inconsistent'], keyCompromise: ['none', 'suspected', 'confirmed'], hijackSignal: [false, true, null] };
    const all = Object.entries(values).reduce((list, [k, vs]) => list.flatMap(e => vs.map(v => ({ ...e, [k]: v }))), [{}]);
    expect(all).toHaveLength(216);
    expect(all.filter(e => propose(e).party === 'principal')).toEqual([]);
    expect(all.filter(e => propose(e).rule === 'authorised_purchase')).toEqual([{ signatureVerified: true, mandateSignature: 'valid', scope: 'in_scope', keyCompromise: 'none', hijackSignal: false }]);
  });
});

describe('what a finding says', () => {
  it('"no fault found" carries the code, the words and the number of the held-out test', () => {
    const f = propose({});
    expect(f.codes).toContain('no_manipulation_trace_found');
    expect(f.text).toMatch(/no fault of the agent's operator or of the platform was found.*no finding against the account holder.*Nobody is proposed\./);
    expect(f.text.toLowerCase()).toContain(NO_TRACE);
    expect(f.limits.find(l => l.code === 'no_manipulation_trace_found').text.toLowerCase()).toContain(NO_TRACE);
    expect(LIABILITY_RULES.rules.find(r => r.rule === 'authorised_purchase').text.toLowerCase()).toContain(NO_TRACE);   // the rule card reads this one
  });
  it('it names the facts the rule used, with their values', () => {
    expect(propose({}).facts).toEqual([
      { fact: 'records', value: 'consistent' }, { fact: 'refusal', value: 'none' }, { fact: 'signatureVerified', value: true }, { fact: 'mandateSignature', value: 'valid' }, { fact: 'scope', value: 'in_scope' },
      { fact: 'reservation', value: 'settled' }, { fact: 'keyCompromise', value: 'none' }, { fact: 'manipulation', value: 'no_trace_found' }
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
    expect(f.rule).toBe('authorised_purchase');
    expect(codesOf(f.unknown)).toEqual(['payment_outcome_not_seen']);
  });
  it('comparisons the caller does not know about are unknown, and nobody is proposed', () => {
    const { compared: _c, reservation: _r, ...older } = ok;
    const f = proposeLiability(older);
    expect(f.party).toBeNull();
    expect(codesOf(f.unknown)).toEqual(['amount_not_compared', 'currency_not_compared', 'counterparty_not_compared', 'account_not_compared', 'reservation_not_found']);
  });
  it('an account that could not be compared is unknown, and a limit of "no fault found" (U20)', () => {
    const f = propose({ compared: { ...ok.compared, account: 'not_compared' } });
    expect(f.rule).toBe('authorised_purchase'); expect(codesOf(f.unknown)).toEqual(['account_not_compared']); expect(codesOf(f.limits)).toContain('account_not_compared');
    expect(codesOf(propose({}).limits)).not.toContain('account_not_compared');
  });
  it('what cannot be checked again for a refused request is said', () => {
    for (const [code, note] of [['counterparty_out_of_scope', 'counterparty_refusal_not_rechecked'], ['category_out_of_scope', 'category_refusal_not_rechecked']]) {
      expect(codesOf(propose({ ...refused, codes: [code] }).unknown), code).toContain(note);
      expect(codesOf(propose({ ...refused, codes: ['over_per_purchase_cap'] }).unknown), code).not.toContain(note);
    }
  });
  it('the signed total: said when it is the reason; a race is unknown and names nobody', () => {
    const f = propose({ ...refused, codes: ['cumulative_cap_exceeded'] });
    expect(f.party).toBe('operator'); expect(codesOf(f.limits)).toContain('over_signed_total');
    expect(codesOf(propose({ ...refused, codes: ['mandate_expired'] }).limits)).not.toContain('over_signed_total');
    const race = propose({ ...refused, codes: ['cumulative_cap_exceeded'], scope: 'unavailable', totalRace: true });
    expect(race).toMatchObject({ party: null, rule: 'evidence_inconsistent' });
    expect(codesOf(race.unknown)).toContain('total_at_refusal_not_known'); expect(codesOf(race.limits)).not.toContain('over_signed_total');
  });
  it('outside the mandate: signed with the agent\'s key, not more (U19)', () => {
    const { text } = propose({ ...refused, codes: ['mandate_expired'] });
    expect(text).toMatch(/signed with the agent's key/); expect(text).not.toMatch(/own key/);
  });
  it('a compromised key: a trace of manipulation and the refusal are mentioned too', () => {
    expect(codesOf(propose({ keyCompromise: 'confirmed', hijackSignal: true }).limits)).toEqual(['key_report_is_the_operators_own', 'manipulation_trace_found']);
    const f = propose({ ...refused, keyCompromise: 'confirmed', codes: ['mandate_expired'] });
    expect(f.codes).toEqual(['key_compromised', 'mandate_expired']); expect(codesOf(f.limits)).toContain('platform_accepted_invalid');
  });
  it('a contradiction is named', () => {
    expect(codesOf(propose({ reservation: 'released', conflicts: ['key_record_conflict'] }).limits)).toEqual(['reservation_released', 'key_record_conflict']);
  });
  it('a purchase that is unusual for the agent is said beside "no fault found"', () => { expect(codesOf(propose({ unusualIntent: true }).limits)).toContain('unusual_for_agent'); });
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
  it('the order of the codes changes nothing', () => {
    const codes = ['counterparty_out_of_scope', 'category_out_of_scope', 'mandate_expired'];
    expect(propose({ ...refused, codes })).toEqual(propose({ ...refused, codes: [...codes].reverse() }));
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
  it('its content belongs to its version: change both together', () => {
    const PINNED = { version: 'kya-liability-v4', sha256: '286bb161200823c6cb054938c67b0d1c612af3885104974cdeee185cda668fc6' };
    const sha256 = createHash('sha256').update(readFileSync(new URL('../liability-rules.json', import.meta.url))).digest('hex');
    expect({ version: LIABILITY_RULES_VERSION, sha256 }).toEqual(PINNED);
  });
});

describe('no party without the facts it needs', () => {
  // What each needed fact means in the raw input, written without the module's own derivation.
  const all = (e, keys, v) => keys.every(k => e.compared?.[k] === v);
  const failing = (e) => e.codes.filter(c => INVALID_CODES.includes(c) || UNVERIFIED_CODES.includes(c));
  const RAW = {
    evidence: { found: e => Array.isArray(e.codes) && !e.codes.includes('made_up') && typeof e.signatureVerified === 'boolean' },
    refusal: {
      none: e => failing(e).length === 0 && e.signatureVerified, outside_mandate: e => failing(e).length > 0 && failing(e).every(c => OUTSIDE_MANDATE_CODES.includes(c)) && e.signatureVerified,
      check_failed: e => failing(e).some(c => INVALID_CODES.includes(c) && (!OUTSIDE_MANDATE_CODES.includes(c) || !e.signatureVerified))
    },
    signatureVerified: { true: e => e.signatureVerified === true }, mandateSignature: { valid: e => e.mandateSignature === 'valid' },
    scope: { in_scope: e => e.scope === 'in_scope', out_of_scope: e => e.scope === 'out_of_scope' },
    keyCompromise: { none: e => e.keyCompromise === 'none', confirmed: e => e.keyCompromise === 'confirmed' },
    manipulation: { no_trace_found: e => e.hijackSignal === false }, reservation: { held: e => e.reservation === 'held', settled: e => e.reservation === 'settled' },
    records: {
      consistent: e => all(e, ['amount', 'currency'], 'same') && e.compared.account !== 'different' && !e.conflicts?.length && e.scope !== 'inconsistent'
        && (e.reservation === 'none' ? e.compared.counterparty !== 'different' : ['held', 'settled'].includes(e.reservation) && e.compared.counterparty === 'same'),
      incomplete: e => !Object.values(e.compared ?? {}).includes('different') && e.reservation !== 'released' && !e.conflicts?.length && e.scope !== 'inconsistent'
    }
  };
  const holds = (e, needs) => Object.entries(needs).every(([fact, values]) => values.some(v => RAW[fact][v](e)));
  const SAME = ok.compared;
  const VALUES = {
    codes: [['reservation_ok'], ['mandate_expired'], ['over_per_purchase_cap', 'dependency_unavailable'], ['mandate_expired', 'replay'], ['credential_revoked'], ['operator_suspended'], ['made_up'], undefined],
    signatureVerified: [true, false, undefined], mandateSignature: ['valid', 'invalid', undefined], scope: ['in_scope', 'out_of_scope', 'unavailable', 'inconsistent', undefined],
    keyCompromise: ['none', 'suspected', 'confirmed', 'unknown', undefined], hijackSignal: [true, false, null], hijackGap: [null, 'page_limit'], reservation: ['settled', 'held', 'released', 'missing', 'none', undefined],
    compared: [SAME, undefined, ...['amount', 'currency', 'counterparty', 'account'].flatMap(k => ['different', 'not_compared'].map(v => ({ ...SAME, [k]: v })))], conflicts: [undefined, ['verdict_conflict']]
  };
  /** Every combination of `values` under `rules`: how often each party is named, the inputs that name one wrongly, the rules that fired. */
  function walkAll(values, rules) {
    const named = { principal: 0, operator: 0, platform: 0 }; const wrong = []; const fired = new Set();
    const keys = Object.keys(values);
    const walk = (i, e) => {
      if (i < keys.length) { for (const v of values[keys[i]]) walk(i + 1, { ...e, [keys[i]]: v }); return; }
      const f = proposeWith(rules, e);
      fired.add(f.text);
      if (f.party === null) return;
      named[f.party]++;
      if (!LIABILITY_RULES.needs[f.party].some(n => holds(e, n))) wrong.push(e);
    };
    walk(0, { found: true });
    return { named, wrong: wrong.slice(0, 3), fired };
  }
  it('over every combination of values; every rule is reached, in this order', () => {
    const { named, wrong, fired } = walkAll(VALUES, LIABILITY_RULES.rules);
    expect(wrong).toEqual([]);
    for (const party of LIABILITY_PARTIES.filter(p => p !== 'principal')) expect(named[party], party).toBeGreaterThan(0);
    expect(named.principal).toBe(0);   // U34
    expect(LIABILITY_RULES.rules.filter(r => ![...fired].some(t => t.startsWith(r.text))).map(r => r.rule)).toEqual([]);
    expect(LIABILITY_RULES.rules.map(r => r.rule)).toEqual([
      'evidence_missing', 'evidence_inconsistent', 'accepted_invalid', 'key_compromised', 'accepted_unverified', 'key_compromise_suspected', 'evidence_missing', 'evidence_missing', 'mandate_unverifiable',
      'outside_mandate', 'evidence_inconsistent', 'hijack_suspected', 'page_limit_reached', 'evidence_missing', 'evidence_inconsistent', 'evidence_inconsistent', 'authorised_purchase', 'evidence_missing'
    ]);
  });
  it('the party rules stand on their own: with any "nobody" rule removed, still no party is named wrongly', () => {
    const FEWER = {
      ...VALUES, codes: [['reservation_ok'], ['mandate_expired'], ['over_per_purchase_cap', 'dependency_unavailable'], ['credential_revoked'], undefined], signatureVerified: [true, false], scope: ['in_scope', 'out_of_scope', 'inconsistent'],
      keyCompromise: ['none', 'suspected', 'confirmed', 'unknown'], hijackGap: [null], reservation: ['settled', 'released', 'missing', 'none'], compared: VALUES.compared.filter(c => c === undefined || !Object.values(c).includes('not_compared') || c.currency === 'not_compared')
    };
    const nobody = LIABILITY_RULES.rules.slice(0, -1).filter(r => r.party === null);
    expect(nobody).toHaveLength(14);
    for (const removed of nobody) expect(walkAll(FEWER, LIABILITY_RULES.rules.filter(r => r !== removed)).wrong, removed.text).toEqual([]);
  });
  it('every rule that names a party asks for at least what the party needs', () => {
    for (const r of LIABILITY_RULES.rules.filter(x => x.party)) {
      expect(LIABILITY_RULES.needs[r.party].some(n => Object.entries(n).every(([k, vs]) => k === 'evidence' || r.when[k]?.every(v => vs.includes(v)))), r.rule).toBe(true);
    }
  });
});
