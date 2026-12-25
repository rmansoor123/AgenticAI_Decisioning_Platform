// plan K2 Task 1 (rulings 8, 12): the trust verdict of one checkout as a verification: result, mandate check, headroom, standing.
import { describe, it, expect } from 'vitest';
import { INVALID_CODES, UNVERIFIED_CODES, INFO_CODES, classOf } from '../reason-codes.js';
import { VERIFICATION_VERSION, MANDATE_CODES, STANDINGS, HIJACK_SIGNALS, verificationOf, intentCodes, hijackLevel } from '../verification.js';

const ok = { verdict: 'verified', codes: ['reservation_ok'], operatorStatus: 'active', spentCents: 250, cumulativeCapCents: 1000 };
const of = (over = {}) => verificationOf({ ...ok, ...over });
const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

describe('verificationOf', () => {
  it('a verified checkout', () => {
    expect(of()).toEqual({ version: 'kya-verify-v1', result: 'verified', codes: ['reservation_ok'], mandateCheck: 'in_scope', headroom: 0.75, operatorStanding: 'active' });
    expect(VERIFICATION_VERSION).toBe('kya-verify-v1');
    expect(of({ codes: ['reservation_existing'] }).mandateCheck).toBe('in_scope');
  });
  it('every invalid code gives invalid, every unverified code unverified; neither has headroom', () => {
    for (const [result, list] of [['invalid', INVALID_CODES], ['unverified', UNVERIFIED_CODES]]) {
      for (const c of list) {
        const mandateCheck = MANDATE_CODES.includes(c) ? 'out_of_scope' : 'not_checked';
        expect(of({ verdict: result, codes: [c] }), c).toMatchObject({ result, codes: [c], mandateCheck, headroom: null });
      }
    }
  });
  it('the mandate codes are frozen, distinct and all invalid', () => {
    expect(MANDATE_CODES).toHaveLength(14);
    expect(new Set(MANDATE_CODES).size).toBe(14);
    expect(MANDATE_CODES.filter(c => !INVALID_CODES.includes(c))).toEqual([]);
    for (const list of [MANDATE_CODES, STANDINGS, HIJACK_SIGNALS]) expect(Object.isFrozen(list)).toBe(true);
  });
  it('a restricted operator with a reservation stays verified', () => {
    expect(of({ codes: ['operator_restricted', 'reservation_ok'], operatorStatus: 'restricted' })).toMatchObject({ result: 'verified', mandateCheck: 'in_scope', operatorStanding: 'restricted' });
  });
  it('operator standing', () => {
    expect(STANDINGS).toEqual(['active', 'restricted', 'not_active', 'unknown']);
    for (const [operatorStatus, standing] of [['active', 'active'], ['restricted', 'restricted'], ['pending', 'not_active'], ['suspended', 'not_active'], [undefined, 'unknown'], [null, 'unknown'], ['constructor', 'unknown']]) {
      expect(of({ operatorStatus }).operatorStanding, String(operatorStatus)).toBe(standing);
    }
  });
  it('headroom is the unspent share, clamped, 4 decimals, and null when it cannot be computed', () => {
    for (const [spentCents, cumulativeCapCents, headroom] of [[0, 1000, 1], [1000, 1000, 0], [1, 3, 0.6667], [1200, 1000, 0], [-5, 1000, 1], [undefined, 1000, null], [1, 0, null], [1, undefined, null], ['1', 1000, null]]) {
      expect(of({ spentCents, cumulativeCapCents }).headroom, `${spentCents}/${cumulativeCapCents}`).toBe(headroom);
    }
  });
  it('codes are stored sorted and once', () => {
    expect(of({ codes: ['reservation_ok', 'operator_restricted', 'reservation_ok'] }).codes).toEqual(['operator_restricted', 'reservation_ok']);
  });
  it('a verdict that its codes do not support is an error', () => {
    for (const [verdict, codes] of [['verified', ['replay']], ['invalid', ['reservation_ok']], ['invalid', ['unknown_key']], [undefined, ['reservation_ok']]]) expect(codeOf(() => of({ verdict, codes })), `${verdict} ${codes}`).toBe('verdict_mismatch');
    for (const codes of [[], ['operator_restricted']]) expect(codeOf(() => of({ codes }))).toBe('verdict_incomplete');
    expect(codeOf(() => of({ codes: ['probably_fine'] }))).toBe('reason_code_unknown');
  });
});

describe('intent and hijack level', () => {
  it('intentCodes', () => {
    const agent = { purpose: 'shopping', categories: ['books', 'home'], category: 'home' };
    for (const [over, codes] of [
      [{}, []], [{ category: 'toys' }, ['category_outside_agent']],
      [{ purpose: 'reordering', category: 'toys' }, ['category_outside_agent']],
      [{ purpose: 'gift_shopping', category: 'toys' }, []],
      [{ purpose: 'price_tracking' }, ['purpose_no_purchase']],
      [{ purpose: 'price_tracking', category: 'toys' }, ['category_outside_agent', 'purpose_no_purchase']],
      [{ purpose: undefined, category: 'toys' }, []], [{ categories: null }, []], [{ categories: 'home' }, []], [{ categories: [1] }, []], [{ category: undefined }, []], [{ category: '' }, []]
    ]) expect(intentCodes({ ...agent, ...over }), JSON.stringify(over)).toEqual(codes);
    for (const none of [undefined, null, {}]) expect(intentCodes(none)).toEqual([]);
  });
  it('hijackLevel over every combination of signals', () => {
    expect(HIJACK_SIGNALS).toEqual(['page_injection', 'page_counterparty_match', 'category_outside_agent', 'purpose_no_purchase']);
    const [inj, match, cat, info] = HIJACK_SIGNALS;
    for (const [signals, level] of [[[], 0], [[cat], 1], [[inj], 2], [[inj, match], 3], [[inj, cat], 3], [[inj, match, cat], 3], [[match], 3], [[match, cat], 3]]) {
      expect(hijackLevel(signals), signals.join()).toBe(level);
      expect(hijackLevel([info, ...signals]), `${info} ${signals}`).toBe(level);   // information only: never changes the level
    }
  });
  it('an unknown signal is an error', () => {
    for (const bad of [['page_injected'], ['page_injection', undefined], ['constructor'], undefined, 'page_injection']) expect(codeOf(() => hijackLevel(bad)), String(bad)).toBe('hijack_signal_unknown');
  });
  it('browse_recorded is an information code; the signals are not trust codes', () => {
    expect(INFO_CODES).toContain('browse_recorded');
    expect(HIJACK_SIGNALS.map(classOf)).toEqual([null, null, null, null]);
  });
});
