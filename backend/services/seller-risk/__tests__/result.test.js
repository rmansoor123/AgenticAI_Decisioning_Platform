// seller plan S1 Task 1: the constructor refuses every combination that the spec does not name.
import { describe, it, expect } from 'vitest';
import { checkResult, unknownResult, CHECKS, OUTCOMES, BASES, REASONS, CONFIRMING_BASES } from '../checks/result.js';

const AT = '2026-12-25T12:00:00.000Z';
const base = { check: 'business', outcome: 'confirmed', reason: 'verified', basis: 'provider', source: 'opencorporates', simulated: false, checkedAt: AT, facts: {} };
const make = (over = {}) => checkResult({ ...base, ...over });
const refused = expect.objectContaining({ code: 'check_result_invalid' });
const allReasons = Object.values(REASONS).flat();

describe('checkResult', () => {
  it('gives a frozen copy with exactly the fields of the spec', () => {
    const facts = { found: true };
    const r = make({ facts });
    facts.found = false;
    expect(r).toEqual({ ...base, facts: { found: true } });
    expect(Object.isFrozen(r) && Object.isFrozen(r.facts)).toBe(true);
  });

  it('allows only the stated outcome, basis and reason together', () => {
    const allowed = new Set();
    for (const outcome of OUTCOMES) for (const basis of BASES) for (const reason of allReasons) {
      try { make({ outcome, basis, reason, simulated: reason === 'simulated_source' }); allowed.add(`${outcome}/${basis}/${reason}`); } catch (e) { expect(e).toEqual(refused); }
    }
    const want = new Set();
    for (const basis of CONFIRMING_BASES) {
      for (const reason of REASONS.confirmed) want.add(`confirmed/${basis}/${reason}`);
      for (const reason of REASONS.contradicted) if (reason !== 'malformed') want.add(`contradicted/${basis}/${reason}`);
    }
    want.add('contradicted/format/malformed');
    want.add('unknown/format/format_only');
    want.add('unknown/claim/claim_only');
    for (const reason of REASONS.unknown) if (!['format_only', 'claim_only'].includes(reason)) want.add(`unknown/none/${reason}`);
    expect(allowed).toEqual(want);
    expect(CONFIRMING_BASES).toEqual(['provider', 'public_list', 'platform_record']);
    expect(REASONS.unknown).toEqual(['not_configured', 'unavailable', 'format_only', 'claim_only', 'not_provided', 'not_supported', 'simulated_source']);
  });

  it('confirms a bank account only with ownership, and a clear screening only with a loaded list and a person', () => {
    for (const facts of [{}, { ownershipMatch: null }, { ownershipMatch: false }]) expect(() => make({ check: 'bank', facts })).toThrow(refused);
    expect(make({ check: 'bank', facts: { ownershipMatch: true } }).outcome).toBe('confirmed');
    for (const facts of [{}, { listLoaded: true }, { listLoaded: false, personScreened: true }]) expect(() => make({ check: 'sanctions', facts })).toThrow(refused);
    expect(make({ check: 'sanctions', facts: { listLoaded: true, personScreened: true } }).outcome).toBe('confirmed');
  });

  it('takes no value that could carry a document, account or tax number, a name or a raw answer', () => {
    for (const v of ['123456789', 'a12345', 12345, 1234567890, -1, NaN, Infinity, 'John Doe', { a: 1 }, [1], undefined, () => 1]) expect(() => make({ facts: { v } })).toThrow(refused);
    for (const facts of [null, [], 'x', { 'Bad Key': true }, { k123456: true }]) expect(() => make({ facts })).toThrow(refused);
    for (const source of ['A B', 'acct-123456789', '', 5, undefined]) expect(() => make({ source })).toThrow(refused);
    expect(make({ facts: { a: true, b: null, c: 0.95, d: 9999, e: 'not_listed' } }).facts.d).toBe(9999);
  });

  it('refuses odd fields', () => {
    for (const over of [{ check: 'x' }, { check: 'toString' }, { outcome: 'ok' }, { basis: 'x' }, { reason: 'x' }, { simulated: 1 }, { checkedAt: 'today' }, { checkedAt: null }, { raw: {} }]) expect(() => make(over)).toThrow(refused);
    expect(() => checkResult()).toThrow(refused);
    expect(() => make({ outcome: 'unknown', basis: 'none', reason: 'simulated_source' })).toThrow(refused);
  });

  it('gives an unknown for every check and every reason', () => {
    for (const check of CHECKS) for (const reason of REASONS.unknown) expect(unknownResult(check, reason)).toMatchObject({ check, outcome: 'unknown', reason, source: null, checkedAt: null });
  });
});
