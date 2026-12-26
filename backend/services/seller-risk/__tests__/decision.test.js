// seller plan S1 Task 2: the honest decision. The table over the required checks is compared with an oracle that looks only at
// the letters of each row, not at check results.
import { describe, it, expect } from 'vitest';
import { honestDecision, describeDecision, REASON_TEXTS, VERSION } from '../decision.js';
import { checkResult, unknownResult, CHECKS, REASONS, reasonsOf, SIMULATOR_SOURCE } from '../checks/result.js';

const AT = '2026-12-25T12:00:00.000Z';
const FACTS = { bank: { ownershipMatch: true }, sanctions: { listLoaded: true, personScreened: true }, business: { statusKnown: true } };
const make = (check, outcome, reason, basis, over = {}) => checkResult({ check, outcome, reason, basis, source: over.simulated ? SIMULATOR_SOURCE : 'test-provider', simulated: false, checkedAt: AT, facts: {}, ...over });
const yes = (check, over = {}) => make(check, 'confirmed', reasonsOf(check, 'confirmed')[0], 'provider', { facts: FACTS[check] ?? {}, ...over });
/** What each check can say against a seller by an answer; a malformed number rests on its format. */
const against = (check) => reasonsOf(check, 'contradicted').filter(r => r !== 'malformed');
const no = (check, reason = against(check)[0], over = {}) => make(check, 'contradicted', reason, 'provider', over);
const dunno = (check, reason = 'unavailable') => unknownResult(check, reason);

const REQUIRED = ['identity', 'business', 'sanctions', 'bank'];
const PERSONAL = ['identity', 'sanctions', 'bank'];
const allYes = () => CHECKS.map(c => yes(c));
const decide = (checks, isCompany = true) => honestDecision({ checks, isCompany });
const replaced = (check, ...by) => [...allYes().filter(r => r.check !== check), ...by];

const rows = (letters, n) => (n === 0 ? [''] : rows(letters, n - 1).flatMap(r => letters.map(l => r + l)));
const BUILD = { y: yes, n: no, u: dunno };

describe('honestDecision table', () => {
  for (const [label, isCompany, needed] of [['company', true, REQUIRED], ['person', false, PERSONAL], ['form not known', undefined, REQUIRED]]) {
    it(`matches the oracle for every outcome of the required checks (${label})`, () => {
      const table = rows(['y', 'n', 'u'], needed.length);
      expect(table).toHaveLength(3 ** needed.length);
      for (const row of table) {
        const d = honestDecision({ checks: needed.map((c, i) => BUILD[row[i]](c)), isCompany });
        const at = (letter) => needed.filter((_, i) => row[i] === letter).sort();
        const reasons = at('n').map(c => `${c}_contradicted`);
        if (row.includes('u')) reasons.push('required_check_missing');
        expect([row, d.action]).toEqual([row, /^y+$/.test(row) ? 'APPROVE' : 'REVIEW']);
        expect(d.reasons).toEqual(reasons.sort());
        expect(d.contradicted.map(e => e.check).sort()).toEqual(at('n'));
        expect(d.missing.map(e => e.check).sort()).toEqual(at('u'));
        expect([...d.required].sort()).toEqual([...needed].sort());
        expect(d.notes).toEqual([]);
        expect(d.simulated).toBe(false);
      }
    });
  }

  it('has the fields of the brief, frozen all the way down, and never rejects', () => {
    const d = decide([no('identity'), no('email', 'disposable')]);
    expect(Object.keys(d)).toEqual(['version', 'action', 'reasons', 'missing', 'contradicted', 'notes', 'required', 'simulated']);
    expect(d.version).toBe('seller-honest-v1');
    expect(VERSION).toBe(d.version);
    for (const v of [d, d.reasons, d.missing, d.contradicted, d.notes, d.required, d.missing[0], d.contradicted[0], d.notes[0]]) expect(Object.isFrozen(v)).toBe(true);
    expect(d.action).toBe('REVIEW');
  });
});

describe('honestDecision rules', () => {
  it('lists a required check that was not run', () => {
    const d = decide([yes('identity'), yes('sanctions')]);
    expect(d.missing).toEqual([{ check: 'business', reason: 'not_run' }, { check: 'bank', reason: 'not_run' }]);
    expect(d.reasons).toEqual(['required_check_missing']);
  });

  it('keeps the reason of an unknown', () => {
    expect(decide(replaced('bank', dunno('bank', 'format_only'))).missing).toEqual([{ check: 'bank', reason: 'format_only' }]);
  });

  it('sends a contradicted fraud list to a person, and an unknown one not', () => {
    const hit = decide(replaced('fraud_lists', no('fraud_lists', 'list_match')));
    expect([hit.action, hit.reasons]).toEqual(['REVIEW', ['fraud_lists_contradicted']]);
    for (const checks of [replaced('fraud_lists', dunno('fraud_lists')), replaced('fraud_lists')]) expect(decide(checks)).toMatchObject({ action: 'APPROVE', missing: [], reasons: [] });
  });

  it('only notes weak signals, and a business check of a person', () => {
    for (const [check, reason] of [['address', 'mismatch'], ['credit', 'not_verified'], ['email', 'disposable'], ['ip', 'anonymous_network']]) {
      expect(decide(replaced(check, no(check, reason)))).toMatchObject({ action: 'APPROVE', reasons: [], contradicted: [], notes: [{ check, reason }] });
    }
    expect(decide(replaced('business', no('business', 'register_inactive')), false)).toMatchObject({ action: 'APPROVE', notes: [{ check: 'business', reason: 'register_inactive' }] });
  });

  it('does not let a register entry without a known status confirm a business', () => {
    for (const facts of [{}, { statusKnown: false }, { statusKnown: null }]) {
      expect(() => yes('business', { facts })).toThrow('check_result_invalid');
      const entry = Object.freeze({ ...yes('business'), facts: Object.freeze(facts) });
      for (const checks of [replaced('business', entry), replaced('business', entry, yes('business')), replaced('business', yes('business'), entry)]) {
        expect(decide(checks)).toMatchObject({ action: 'REVIEW', missing: [{ check: 'business', reason: 'invalid_result' }] });
      }
      expect(decide(replaced('business', entry), false).action).toBe('APPROVE');
    }
  });

  it('takes the worse of two results for one check', () => {
    for (const check of REQUIRED) {
      for (const [a, b, want] of [[yes, dunno, 'missing'], [yes, no, 'contradicted'], [dunno, no, 'contradicted']]) {
        for (const pair of [[a(check), b(check)], [b(check), a(check)]]) {
          const d = decide(replaced(check, ...pair));
          expect([d.action, d[want].map(e => e.check), d.missing.length + d.contradicted.length]).toEqual(['REVIEW', [check], 1]);
        }
      }
    }
  });

  it('says so when a counting result is simulated', () => {
    for (const check of CHECKS) expect(decide(replaced(check, yes(check, { simulated: true }))).simulated).toBe(true);
    expect(decide(replaced('bank', dunno('bank', 'simulated_source'))).simulated).toBe(true);
    expect(decide(replaced('bank', yes('bank', { simulated: true }), yes('bank'))).simulated).toBe(true);
    // the worse result counts, so the simulated confirmation beside it does not
    expect(decide(replaced('bank', yes('bank', { simulated: true }), no('bank'))).simulated).toBe(false);
  });

  it('asks a person when a fraud-list result cannot be read, however it got that way', () => {
    for (const real of [no('fraud_lists', 'list_match'), yes('fraud_lists'), dunno('fraud_lists')]) {
      const unreadable = [JSON.parse(JSON.stringify(real)), { ...real }, Object.freeze({ ...real, extra: 1 })];
      for (const fake of unreadable) {
        // beside every unknown too, also those whose reason sorts before invalid_result
        for (const beside of [[], [yes('fraud_lists')], ...reasonsOf('fraud_lists', 'unknown').map(r => [dunno('fraud_lists', r)])]) {
          for (const checks of [replaced('fraud_lists', fake, ...beside), replaced('fraud_lists', ...beside, fake)]) {
            expect(decide(checks)).toMatchObject({ action: 'REVIEW', reasons: ['required_check_missing'], missing: [{ check: 'fraud_lists', reason: 'invalid_result' }] });
          }
        }
      }
    }
    for (const checks of [replaced('fraud_lists'), ...reasonsOf('fraud_lists', 'unknown').map(r => replaced('fraud_lists', dunno('fraud_lists', r)))]) {
      expect(decide(checks)).toMatchObject({ action: 'APPROVE', missing: [] });
    }
  });

  it('keeps a stored simulated result marked as simulated', () => {
    for (const check of CHECKS) {
      for (const real of [yes(check, { simulated: true }), no(check, undefined, { simulated: true }), dunno(check, 'simulated_source')]) {
        expect(decide(replaced(check, JSON.parse(JSON.stringify(real)))).simulated).toBe(true);
      }
    }
    expect(decide(replaced('bank', { ...yes('bank'), simulated: 'yes' })).simulated).toBe(false);
  });

  it('marks a tie as simulated in either order', () => {
    for (const make2 of [yes, dunno, no]) {
      const real = make2('bank');
      const made = checkResult({ ...real, source: SIMULATOR_SOURCE, simulated: true, facts: { ...real.facts } });
      for (const pair of [[made, real], [real, made]]) expect(decide(replaced('bank', ...pair)).simulated).toBe(true);
    }
  });

  it('lists two notes in the same order whatever the order of the list', () => {
    const [ip, email] = [no('ip', 'hosting_network'), no('email', 'disposable')];
    for (const pair of [[ip, email], [email, ip]]) {
      expect(decide(replaced('ip', ...pair).filter(r => r.check !== 'email' || r === email)).notes.map(e => e.check)).toEqual(['email', 'ip']);
    }
  });

  it('reads the entries of the list only, not other keys', () => {
    const list = Object.assign(allYes(), { extra: no('identity'), '-1': no('bank'), '01': no('sanctions') });
    expect(decide(list)).toMatchObject({ action: 'APPROVE', contradicted: [] });
  });

  it('does not depend on the order of the list', () => {
    const permutations = (list) => (list.length < 2 ? [list] : list.flatMap((x, i) => permutations(list.filter((_, j) => j !== i)).map(p => [x, ...p])));
    const mixed = [dunno('bank', 'unavailable'), dunno('bank', 'format_only'), no('email', 'undeliverable'), no('email', 'disposable'), dunno('business', 'not_answered'), dunno('business', 'not_configured'), { check: 'identity' }];
    const all = permutations(mixed).map(p => honestDecision({ checks: p, isCompany: true }));
    expect(all).toHaveLength(5040);
    for (const d of all) expect(d).toEqual(all[0]);
  });

  it('never turns REVIEW into APPROVE when an unknown or contradicted result is added', () => {
    const worse = CHECKS.flatMap(check => [
      ...reasonsOf(check, 'unknown').map(r => unknownResult(check, r)),
      ...against(check).map(r => no(check, r)),
      { check, outcome: 'contradicted' }, { check, outcome: 'confirmed' },
    ]);
    const bases = [[], allYes(), replaced('bank'), replaced('bank', dunno('bank')), replaced('identity', no('identity')), replaced('business', dunno('business', 'not_answered'))];
    for (const base of bases) for (const isCompany of [true, false]) {
      const before = decide(base, isCompany).action;
      for (const extra of worse) if (before === 'REVIEW') expect(decide([...base, extra], isCompany).action).toBe('REVIEW');
    }
  });

  it('takes nothing but the checks and the company form', () => {
    const extra = { checks: allYes(), isCompany: true, country: 'XX', name: 'Someone', language: 'xx', nationality: 'XX' };
    expect(honestDecision(extra)).toEqual(decide(allYes()));
  });

  it('does not change its input', () => {
    const checks = [no('identity'), dunno('bank'), yes('business'), { check: 'sanctions', outcome: 'confirmed' }];
    const copy = structuredClone(checks), list = [...checks];
    honestDecision(Object.freeze({ checks, isCompany: true }));
    expect(checks).toEqual(copy);
    checks.forEach((r, i) => expect(r).toBe(list[i]));
    expect(Object.isFrozen(checks) || Object.isFrozen(checks[3])).toBe(false);
  });
});

describe('honestDecision with hostile input', () => {
  const boom = () => { throw new Error('boom'); };
  const good = yes('identity');

  it('never confirms from a result that checkResult did not make, or a broken one', () => {
    const inherited = Object.freeze(Object.create(good));
    const getters = Object.freeze(Object.defineProperties({}, Object.fromEntries(Object.keys(good).map(k => [k, { get: () => good[k], enumerable: true }]))));
    const fakes = [
      { ...good }, // not frozen
      Object.freeze({ ...good, facts: {} }), // facts not frozen
      Object.freeze({ ...good, extra: 1 }),
      Object.freeze({ ...good, basis: 'claim' }),
      Object.freeze({ ...good, basis: 'format' }),
      Object.freeze({ ...good, checkedAt: null }),
      Object.freeze({ check: 'identity', outcome: 'confirmed' }),
      inherited, getters,
      // one accessor among plain fields, each field in turn
      ...Object.keys(good).filter(k => k !== 'check').map(k => Object.freeze(Object.defineProperty({ ...good }, k, { get: () => good[k], enumerable: true }))),
      new Proxy(good, { getOwnPropertyDescriptor: boom }),
      new Proxy(good, { ownKeys: boom }),
    ];
    for (const fake of fakes) {
      const d = decide(replaced('identity', fake));
      expect(d.action).toBe('REVIEW');
      expect(d.missing.map(e => e.check)).toEqual(['identity']);
    }
    expect(decide(replaced('identity', { ...good })).missing).toEqual([{ check: 'identity', reason: 'invalid_result' }]);
  });

  it('never throws', () => {
    const revoked = Proxy.revocable([], {}); revoked.revoke();
    const items = [null, undefined, 0, 'identity', true, [], {}, () => 1, Symbol('x'), 10n, { check: 'toString' }, { check: {} }, { get check() { return boom(); } }, revoked.proxy, new Proxy({}, { get: boom, getOwnPropertyDescriptor: boom })];
    expect(decide(items).action).toBe('REVIEW');
    expect(decide([...allYes(), ...items]).action).toBe('APPROVE'); // none of them names a check
    const trapped = [...allYes()]; Object.defineProperty(trapped, 0, { get: boom, enumerable: true });
    expect(decide(trapped)).toMatchObject({ action: 'REVIEW', missing: [{ check: 'identity', reason: 'not_run' }] });
    for (const input of [undefined, null, 5, 'x', {}, { checks: null }, { checks: 'x' }, { checks: { length: 1, 0: good } }, { checks: revoked.proxy }, { get checks() { return boom(); } }, { checks: new Proxy([], { ownKeys: boom }) }]) {
      const d = honestDecision(input);
      expect([d.action, d.missing.length, d.required.length]).toEqual(['REVIEW', 4, 4]);
    }
    expect(honestDecision({ checks: allYes().filter(r => r.check !== 'business'), get isCompany() { return boom(); } }).action).toBe('REVIEW');
    for (const isCompany of [null, 0, '', 'false']) expect(decide([], isCompany).required).toContain('business');
  });
});

describe('describeDecision', () => {
  const sentences = (d) => {
    const out = describeDecision(d);
    expect(out).toHaveLength(d.reasons.length + d.missing.length + d.notes.length);
    for (const s of out) {
      expect(s).toMatch(/^[A-Z][^_{}]{5,160}\.$/);
      expect(s).not.toMatch(/undefined|null|KYC|KYB|OFAC|AML|VPN|proxy|API|sender|hold up|fraudster| mail /);
    }
    expect(new Set(out).size).toBe(out.length);
    return out;
  };

  it('gives one sentence for every reason, missing check and note', () => {
    expect(sentences(decide(allYes()))).toEqual([]);
    expect(sentences(decide([]))).toContain('The bank account check has not been run.');
    sentences(decide(CHECKS.map(c => no(c))));
    for (const check of CHECKS) for (const reason of against(check)) sentences(decide(replaced(check, no(check, reason))));
    for (const check of REQUIRED) for (const reason of reasonsOf(check, 'unknown')) sentences(decide(replaced(check, dunno(check, reason))));
    sentences(decide(replaced('identity', { check: 'identity' })));
    sentences(decide(replaced('identity', make('identity', 'contradicted', 'malformed', 'format'))));
  });

  it('has a text for every reason', () => {
    const all = [...Object.values(REASONS).flat(), 'not_run', 'status_unknown', 'invalid_result'];
    for (const reason of all) {
      expect(Object.hasOwn(REASON_TEXTS, reason), reason).toBe(true);
      expect(REASON_TEXTS[reason]).toMatch(/^[a-z][^_{}]{5,}[a-z]$/);
    }
    expect(Object.isFrozen(REASON_TEXTS)).toBe(true);
  });

  it('says what was really checked, without accusing', () => {
    const first = (check, reason) => describeDecision(decide(replaced(check, no(check, reason))))[0];
    expect(first('fraud_lists', 'list_match')).toBe("The seller's e-mail address is on a list of reported addresses; this is not proof, a person must check it.");
    expect(first('business', 'register_inactive')).toBe('The business check found that the business is no longer active, so a person needs to look at it.');
    expect(first('identity', 'mismatch')).toBe('The identity check found details that do not match, so a person needs to look at it.');
    expect(first('bank', 'not_verified')).toBe('The bank account check could not verify the details, so a person needs to look at it.');
    const note = (reason) => describeDecision(decide(replaced('ip', no('ip', reason))))[0];
    expect(note('anonymous_network')).toContain('goes through a service that hides its origin');
    expect(note('abuse_reports')).toContain('the internet address has been reported for misuse');
    expect(describeDecision(decide(replaced('bank', dunno('bank', 'claim_only'))))).toContain('The bank account check rests only on what was stated by the seller.');
  });

  it('reads a stored copy, and does not call a list match proof', () => {
    const d = decide(replaced('sanctions', no('sanctions', 'list_match')));
    expect(describeDecision(JSON.parse(JSON.stringify(d)))).toEqual(describeDecision(d));
    expect(describeDecision(d)[0]).toMatch(/not proof/);
  });
});
