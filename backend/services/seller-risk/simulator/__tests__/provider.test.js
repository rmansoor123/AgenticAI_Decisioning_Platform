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

const many = Array.from({ length: 30 }, (_, i) => planSellers({ seed: i + 1, count: 200 })).flatMap((p, i) => {
  const of = createSimulatedProvider({ plan: p, seed: i + 1 });
  return p.sellers.map(s => ({ ...s.truth, results: Object.fromEntries(CHECKS.map(c => [c, of.check(c, idOf(s), p.runId)])) }));
});
const share = (list, test) => list.filter(test).length / list.length;
const contradicted = (check) => (s) => s.results[check].outcome === 'contradicted';
const ofKind = (kind) => many.filter(s => s.kind === kind);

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

describe('errors at the stated rates (30 seeds)', () => {
  it('has outages in every check', () => {
    for (const c of CHECKS) {
      const out = share(many, s => s.results[c].reason === 'unavailable' && s.results[c].facts.outage === true);
      expect([c, Math.abs(out - RATES.outage) < 0.015]).toEqual([c, true]);
    }
  });

  it('lets most stolen identities pass the document check; the bank check catches a part', () => {
    const stolen = ofKind('stolen_identity');
    expect(share(stolen, s => s.results.identity.outcome === 'confirmed')).toBeGreaterThan(0.75);
    for (const kind of ['stolen_identity', 'foreign_bank_account']) {
      const caught = share(ofKind(kind), contradicted('bank'));
      expect(caught).toBeGreaterThan(0.4);
      expect(caught).toBeLessThan(0.75);
    }
  });

  it('misses a part of every kind of fraud', () => {
    for (const [kind, check] of [['synthetic_identity', 'identity'], ['shell_company', 'business'], ['sanctioned_front', 'sanctions']]) {
      const caught = share(ofKind(kind), contradicted(check));
      expect([kind, caught > 0.2 && caught < 0.85]).toEqual([kind, true]);
    }
    const back = many.filter(s => s.attributes.bannedBefore);
    expect(share(back, contradicted('fraud_lists'))).toBeGreaterThan(0.3);
    expect(share(back, contradicted('fraud_lists'))).toBeLessThan(0.8);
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
