// seller plan S1 Task 1: the constructor refuses every combination that the spec does not name.
import { describe, it, expect } from 'vitest';
import { checkResult, unknownResult, CHECKS, OUTCOMES, BASES, REASONS, CONFIRMING_BASES, NOT_A_PROVIDER, SIMULATOR_SOURCE, reasonsOf } from '../checks/result.js';

const AT = '2026-12-25T12:00:00.000Z';
const base = { check: 'business', outcome: 'confirmed', reason: 'registered', basis: 'provider', source: 'opencorporates', simulated: false, checkedAt: AT, facts: { statusKnown: true } };
const make = (over = {}) => checkResult({ ...base, ...over });
const refused = expect.objectContaining({ code: 'check_result_invalid' });
const allReasons = Object.values(REASONS).flat();

describe('checkResult', () => {
  it('gives a frozen copy with exactly the fields of the spec', () => {
    const facts = { statusKnown: true };
    const r = make({ facts });
    facts.statusKnown = false;
    expect(r).toEqual({ ...base, facts: { statusKnown: true } });
    expect(Object.isFrozen(r) && Object.isFrozen(r.facts)).toBe(true);
  });

  it('allows only the stated check, outcome, basis and reason together', () => {
    const facts = { statusKnown: true, ownershipMatch: true, listLoaded: true, personScreened: true };
    for (const check of CHECKS) {
      const allowed = new Set(), want = new Set();
      for (const outcome of OUTCOMES) for (const basis of BASES) for (const reason of allReasons) {
        try { make({ check, outcome, basis, reason, facts, source: SIMULATOR_SOURCE, simulated: true }); allowed.add(`${outcome}/${basis}/${reason}`); } catch (e) { expect(e).toEqual(refused); }
      }
      for (const outcome of ['confirmed', 'contradicted']) for (const reason of reasonsOf(check, outcome)) {
        for (const basis of reason === 'malformed' ? ['format'] : CONFIRMING_BASES) want.add(`${outcome}/${basis}/${reason}`);
      }
      for (const reason of reasonsOf(check, 'unknown')) want.add(`unknown/${{ format_only: 'format', claim_only: 'claim' }[reason] ?? 'none'}/${reason}`);
      expect(allowed).toEqual(want);
    }
    expect(CONFIRMING_BASES).toEqual(['provider', 'public_list', 'platform_record']);
    expect(REASONS.unknown).toEqual(['not_configured', 'unavailable', 'format_only', 'claim_only', 'not_provided', 'not_supported', 'simulated_source', 'weak_match', 'not_answered', 'not_run']);
  });

  it('ties the reasons to the checks', () => {
    expect(Object.fromEntries(CHECKS.map(c => [c, reasonsOf(c, 'confirmed')]))).toEqual({ identity: ['verified'], business: ['registered'], address: ['address_exists'], sanctions: ['not_listed'], fraud_lists: ['not_listed'], bank: ['verified'], credit: ['verified'], email: ['deliverable'], ip: ['no_anonymous_network'] });
    expect(() => make({ check: 'identity', reason: 'address_exists' })).toThrow(refused);
    expect(() => make({ check: 'ip', outcome: 'unknown', basis: 'none', reason: 'weak_match' })).toThrow(refused);
  });

  it('lets nobody find anything who asked nobody', () => {
    expect([...NOT_A_PROVIDER].sort()).toEqual(['aba-checksum', 'deterministic-model', 'format-validation', 'internal', 'none', 'pre-qualified', 'simulation']);
    for (const source of [...NOT_A_PROVIDER, null]) for (const simulated of [true, false]) for (const over of [{}, { outcome: 'contradicted', reason: 'mismatch' }]) expect(() => make({ source, simulated, ...over })).toThrow(refused);
    expect(make({ source: 'seller-simulator', simulated: true })).toMatchObject({ outcome: 'confirmed', simulated: true });
    expect(() => make({ source: 'seller-simulator', simulated: false })).toThrow(refused);
    expect(() => make({ source: 'opencorporates', simulated: true })).toThrow(refused);
    expect(() => unknownResult('ip', 'unavailable', { source: 'seller-simulator' })).toThrow(refused);
  });

  it('confirms a bank account only with ownership, and a clear screening only with a loaded list and a person, a business only with a known status', () => {
    for (const facts of [{}, { ownershipMatch: null }, { ownershipMatch: false }]) expect(() => make({ check: 'bank', reason: 'verified', facts })).toThrow(refused);
    expect(make({ check: 'bank', reason: 'verified', facts: { ownershipMatch: true } }).outcome).toBe('confirmed');
    for (const facts of [{}, { listLoaded: true }, { listLoaded: false, personScreened: true }]) expect(() => make({ check: 'sanctions', reason: 'not_listed', facts })).toThrow(refused);
    expect(make({ check: 'sanctions', reason: 'not_listed', facts: { listLoaded: true, personScreened: true } }).outcome).toBe('confirmed');
    for (const facts of [{}, { statusKnown: false }, { statusKnown: null }, { statusKnown: 'verified' }]) expect(() => make({ facts })).toThrow(refused);
  });

  it('takes no value that could carry a document, account or tax number, a name or a raw answer', () => {
    for (const v of ['123456789', 'a12345', 12345, 1234567890, 1234.567, 12.345, 1e-7, 0.1234, -1, NaN, Infinity, 'John Doe', 'john', 'smith-trading', { a: 1 }, [1], undefined, () => 1]) expect(() => make({ facts: { statusKnown: true, v } })).toThrow(refused);
    for (const facts of [null, [], 'x', { statusKnown: true, 'Bad Key': true }, { statusKnown: true, k123456: true }]) expect(() => make({ facts })).toThrow(refused);
    expect(() => make({ facts: { statusKnown: true, [Symbol('12345')]: true } })).toThrow(refused);
    expect(() => make({ [Symbol('raw')]: {} })).toThrow(refused);
    for (const source of ['A B', 'acct-123456789', '', 5, undefined]) expect(() => make({ source })).toThrow(refused);
    expect(make({ facts: { statusKnown: true, a: true, b: null, c: 0.95, d: 9999, e: 'not_listed' } }).facts.d).toBe(9999);
  });

  it('refuses odd fields', () => {
    for (const over of [{ check: 'x' }, { check: 'toString' }, { outcome: 'ok' }, { basis: 'x' }, { reason: 'x' }, { simulated: 1 }, { checkedAt: 'today' }, { checkedAt: null }, { raw: {} }]) expect(() => make(over)).toThrow(refused);
    const throws = { get check() { throw new Error('secret'); } };
    for (const input of [undefined, null, 5, 'x', [], {}, throws, { ...base, facts: new Proxy({}, { ownKeys() { throw new Error('secret'); } }) }]) expect(() => checkResult(input)).toThrow(refused);
    expect(() => make({ outcome: 'unknown', basis: 'none', reason: 'simulated_source' })).toThrow(refused);
  });

  it('gives an unknown for every check and every reason', () => {
    for (const check of CHECKS) for (const reason of reasonsOf(check, 'unknown')) expect(unknownResult(check, reason)).toMatchObject({ check, outcome: 'unknown', reason, source: null, checkedAt: null });
  });
});
