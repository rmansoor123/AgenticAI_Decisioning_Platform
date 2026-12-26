// seller plan S1 Task 4: the simulated provider. Rates are measured on seeds under 100.
import { describe, it, expect } from 'vitest';
import { createSimulatedProvider } from '../provider.js';
import { planSellers } from '../plan.js';
import { RATES } from '../catalog.js';
import { CHECKS } from '../../checks/result.js';
import { honestDecision } from '../../decision.js';

const plan = planSellers({ seed: 5101, count: 200 });
const provider = createSimulatedProvider({ plan, seed: 5101 });
const idOf = (s) => s.sellerData.sellerId;
const runAll = (p, of, checks = CHECKS, sellers = p.sellers) => new Map(sellers.flatMap(s => checks.map(c => [`${idOf(s)}/${c}`, of.check(c, idOf(s), p.runId)])));

const resultsFor = (variant) => Array.from({ length: 40 }, (_, i) => planSellers({ seed: i + 1, count: 400 })).flatMap((p, i) => {
  const of = createSimulatedProvider({ plan: p, seed: i + 1, ...(variant && { variant }) });
  return p.sellers.map(s => ({ ...s.truth, id: idOf(s), results: Object.fromEntries(CHECKS.map(c => [c, of.check(c, idOf(s), p.runId)])) }));
});
const many = resultsFor();
const optimistic = resultsFor('optimistic');
const share = (list, test) => list.filter(test).length / list.length;
const contradicted = (check) => (s) => s.results[check].outcome === 'contradicted';
const ofKind = (kind, list = many) => list.filter(s => s.kind === kind);
/** The counted share is within 4 standard errors of the stated rate, on a group large enough to tell. */
function expectRate(label, group, test, rate) {
  expect([label, group.length >= 60]).toEqual([label, true]);
  const got = share(group, test);
  expect([label, got, Math.abs(got - rate) <= 4 * Math.sqrt(rate * (1 - rate) / group.length)]).toEqual([label, got, true]);
}

describe('createSimulatedProvider', () => {
  it('answers every check with a marked, frozen check result', () => {
    for (const [key, r] of runAll(plan, provider)) {
      expect(r).toMatchObject({ check: key.split('/')[1], simulated: true, source: 'seller-simulator' });
      expect(Object.isFrozen(r)).toBe(true);
    }
  });

  it('does not depend on the order or the number of calls', () => {
    const forward = runAll(plan, provider);
    const backward = runAll(plan, createSimulatedProvider({ plan, seed: 5101 }), [...CHECKS].reverse(), [...plan.sellers].reverse());
    for (const [key, r] of forward) expect(backward.get(key)).toEqual(r);
    expect(runAll(plan, provider)).toEqual(forward);
    expect(runAll(plan, createSimulatedProvider({ plan, seed: 5102 }))).not.toEqual(forward);
  });

  it('refuses sellers outside its run, other runs and checks that do not exist', () => {
    const other = planSellers({ seed: 5102, count: 200 });
    const known = idOf(plan.sellers[0]);
    for (const id of ['SLR-ABC123', idOf(other.sellers[0]), '__proto__', '', null, undefined]) expect(() => provider.check('identity', id, plan.runId)).toThrow('seller_not_in_run');
    for (const run of [other.runId, 'live', '', null, undefined]) expect(() => provider.check('identity', known, run)).toThrow('run_unknown');
    for (const check of ['height', 'constructor', undefined]) expect(() => provider.check(check, known, plan.runId)).toThrow('check_unknown');
  });

  it('refuses a plan with sellers that do not carry the mark of the run', () => {
    const forged = { ...plan, sellers: [{ ...plan.sellers[0], sellerData: { ...plan.sellers[0].sellerData, sellerId: 'SLR-ABC123' } }] };
    expect(() => createSimulatedProvider({ plan: forged, seed: 1 })).toThrow('plan_invalid');
    expect(() => createSimulatedProvider({ plan: { ...plan, runId: 'live' }, seed: 1 })).toThrow('plan_invalid');
    expect(() => createSimulatedProvider({ plan, seed: undefined })).toThrow('seed_invalid');
  });

  it('answers from what an outside party knows, never from the label', () => {
    const relabelled = { ...plan, sellers: plan.sellers.map(s => ({ ...s, truth: { attributes: s.truth.attributes } })) };
    expect(runAll(plan, createSimulatedProvider({ plan: relabelled, seed: 5101 }))).toEqual(runAll(plan, provider));
  });
});

describe('errors at the stated rates (40 seeds)', () => {
  const on = 1 - RATES.outage;
  const plain = (a) => !a.mistyped && !a.earlierNameOnFile && !a.documentForeign && a.document === 'genuine' && a.documentOf === 'seller' && a.accountOf === 'seller';
  const having = (test) => many.filter(s => test(s.attributes));

  it('has outages in every check', () => {
    for (const c of CHECKS.filter(x => x !== 'address')) expectRate(c, many, s => s.results[c].reason === 'unavailable' && Object.keys(s.results[c].facts).length === 0, RATES.outage);
    expectRate('address', having(a => a.addressExists), s => s.results.address.reason === 'unavailable', RATES.outage);
  });

  it('counts as stated for every rate', () => {
    const R = RATES;
    expectRate('invented', having(a => a.document === 'invented'), contradicted('identity'), on * R.identity.inventedCaught);
    expectRate('wrong person', having(a => a.documentOf === 'another_person'), contradicted('identity'), on * R.identity.wrongPersonCaught);
    expectRate('earlier name, identity', having(a => a.earlierNameOnFile && !a.documentForeign), contradicted('identity'), on * (R.identity.earlierNameContradicted + (1 - R.identity.earlierNameContradicted) * R.falseAlarm));
    const foreign = having(a => a.documentForeign && plain({ ...a, documentForeign: false, accountOf: 'seller' }));
    expectRate('foreign, not supported', foreign, s => s.results.identity.reason === 'not_supported', on * R.identity.foreignNotSupported);
    expectRate('foreign, contradicted', foreign, contradicted('identity'), on * (1 - R.identity.foreignNotSupported) * (R.identity.foreignContradicted + (1 - R.identity.foreignContradicted) * R.falseAlarm));
    const caught = (rate) => on * (rate + (1 - rate) * R.falseAlarm);
    expectRate('wrong owner', having(a => a.accountOf === 'another_person'), contradicted('bank'), caught(R.bank.wrongOwnerCaught));
    expectRate('earlier name, bank', having(a => a.earlierNameOnFile), contradicted('bank'), caught(R.bank.earlierNameContradicted));
    expectRate('mistyped document', having(a => a.mistyped === 'documentNumber' && !a.documentForeign), contradicted('identity'), caught(R.mistypedContradicted));
    expectRate('mistyped account', having(a => ['accountNumber', 'routingNumber'].includes(a.mistyped)), contradicted('bank'), caught(R.mistypedContradicted));
    expectRate('mistyped registration', having(a => a.mistyped === 'businessRegistrationNumber'), contradicted('business'), caught(R.mistypedContradicted));
    expectRate('inactive', having(a => a.register === 'inactive'), contradicted('business'), caught(R.business.inactiveCaught));
    expectRate('no entry', having(a => a.register === 'not_found'), contradicted('business'), on * R.business.notFoundContradicted);
    expectRate('no such address', having(a => !a.addressExists), contradicted('address'), on * R.address.missingFound);
    for (const c of ['identity', 'bank']) expectRate(`false alarm, ${c}`, having(plain), contradicted(c), on * R.falseAlarm);
    expectRate('false alarm, business', having(a => plain(a) && a.register === 'active'), contradicted('business'), on * R.falseAlarm);
  });

  it('does not find what no present source could find: a hidden owner or a seller who returns', () => {
    for (const [label, list, check] of [['owner', having(a => a.hiddenOwner !== null), 'sanctions'], ['return', having(a => a.bannedBefore), 'fraud_lists'],
      ['all others, sanctions', having(a => a.hiddenOwner === null), 'sanctions'], ['all others, lists', having(a => !a.bannedBefore), 'fraud_lists']]) {
      expectRate(label, list, contradicted(check), on * RATES.falseAlarm);
    }
  });

  it('gives no sign whether an unknown address is an outage or missing', () => {
    const facts = new Set(many.filter(s => s.results.address.outcome === 'unknown').map(s => JSON.stringify({ ...s.results.address })));
    expect(facts.size).toBe(1);
  });

  it('is sometimes wrong about honest sellers, more often about three lookalikes', () => {
    const wrong = (s) => ['identity', 'bank', 'business'].some(c => contradicted(c)(s));
    const ordinary = share(ofKind('ordinary'), wrong);
    expect(ordinary).toBeGreaterThan(0);
    expect(ordinary).toBeLessThan(0.08);
    for (const kind of ['unusual_document', 'name_changed', 'typing_error']) expect([kind, share(ofKind(kind), wrong) > 3 * ordinary]).toEqual([kind, true]);
  });

  it('never finds a register entry for a person without a company', () => {
    for (const s of many.filter(x => !x.isCompany)) expect(s.results.business.outcome).toBe('unknown');
  });

  it('has an optimistic variant that differs only in these two checks', () => {
    many.forEach((s, i) => {
      for (const c of CHECKS.filter(x => !['sanctions', 'fraud_lists'].includes(x))) expect(optimistic[i].results[c]).toEqual(s.results[c]);
    });
    const O = RATES.optimistic;
    expectRate('owner', optimistic.filter(s => s.attributes.hiddenOwner !== null), contradicted('sanctions'), on * O.hiddenOwnerFound);
    const back = optimistic.filter(s => s.attributes.bannedBefore);
    expect(Math.abs(share(back, contradicted('fraud_lists')) - 0.6)).toBeLessThan(0.07);
  });

  it('in the optimistic variant a hit depends on what is shared, whoever shares it', () => {
    const O = RATES.optimistic.sharedFieldFound;
    const earlier = (s) => [...new Set(s.attributes.links.filter(l => l.sellerId < s.id).flatMap(l => l.fields))].filter(f => f in O).sort().join();
    const groups = Map.groupBy(optimistic, earlier);
    for (const [fields, group] of groups) {
      if (group.length < 60) continue;
      const rate = fields === '' ? RATES.falseAlarm : 1 - fields.split(',').reduce((miss, f) => miss * (1 - O[f]), 1);
      expectRate(fields, group, contradicted('fraud_lists'), on * rate);
    }
    const sharing = (kind) => ofKind(kind, optimistic).filter(s => earlier(s) !== '');
    for (const kind of ['family_address', 'shared_office']) expect([kind, share(sharing(kind), contradicted('fraud_lists')) > 0.1]).toEqual([kind, true]);
    // the banned seller itself had nobody before it
    expectRate('first', ofKind('returning_banned', optimistic).filter(s => !s.attributes.bannedBefore), contradicted('fraud_lists'), on * RATES.falseAlarm);
  });

  it('refuses a variant that does not exist', () => {
    for (const variant of ['best', '', null, 'constructor']) expect(() => createSimulatedProvider({ plan, seed: 1, variant })).toThrow('variant_unknown');
    expect([provider.variant, createSimulatedProvider({ plan, seed: 1, variant: 'optimistic' }).variant]).toEqual(['present', 'optimistic']);
  });

  it('gives results that the honest decision can read: some approvals and some reviews in both classes', () => {
    for (const cls of ['fraud', 'honest']) {
      const actions = new Set(many.filter(s => s.class === cls).map(s => {
        const d = honestDecision({ checks: Object.values(s.results), isCompany: s.isCompany });
        expect(d.simulated).toBe(true);
        expect(d.missing.some(m => m.reason === 'invalid_result')).toBe(false);
        return d.action;
      }));
      expect([...actions].sort()).toEqual(['APPROVE', 'REVIEW']);
    }
  });
});
