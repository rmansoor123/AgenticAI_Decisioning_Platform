// seller plan S2 Task 5: the plan of sellers who share details. Seeds under 100.
import { createHash } from 'crypto';
import { describe, it, expect } from 'vitest';
import { planSellers } from '../plan.js';
import { HONEST_GROUPS, KEEPS_STRONG, LINK_DEVELOPMENT_SEEDS, LINK_SHARES, MAY_KNOW_BLOCKED, REFUSED_SEEDS, RETURN_CLASSES, REWRITINGS, assertLinkSeed, planLinks } from '../links-plan.js';

const SEEDS = [1, 2, 3, 4, 5, 6];
const plans = SEEDS.map(seed => planLinks({ seed }));
const all = plans.flatMap(p => p.sellers);
const idOf = (s) => s.sellerData.sellerId;
const has = (s, field) => s.sellerData[field] !== '';
const groups = plans.flatMap(p => [...Map.groupBy(p.sellers.filter(s => s.truth.group !== null), s => s.truth.group).values()]);
const DETAILS = ['businessName', 'businessRegistrationNumber', 'taxId', 'email', 'phone', 'address', 'documentNumber', 'accountNumber', 'ipAddress', 'website'];
const shared = (a, b) => DETAILS.filter(f => a.sellerData[f] === b.sellerData[f] && has(a, f)).sort();

it('leaves the plans of S1 as they were, byte for byte', () => {
  for (const [seed, count, hash] of [[7, 100, 'd34c95b58c4e3008056b4e2381e92071f1478003254b57a5e2f1c2c680666176'], [41, 200, '2506d798a84dab5f2e5dc019d2a8923c6b686515d51ad0245f9be2ccf1f4da49'], [99, 400, 'e121bb86f5f227799afd93e717af4d7c7564be09a374853d704d3e3261767ec4']]) {
    expect(createHash('sha256').update(JSON.stringify(planSellers({ seed, count }))).digest('hex')).toBe(hash);
  }
});

describe('planLinks', () => {
  it('is the same for a seed, another one for another seed, and frozen', () => {
    expect(planLinks({ seed: 1 })).toEqual(plans[0]);
    expect(plans[1].sellers.map(s => s.sellerData.phone)).not.toEqual(plans[0].sellers.map(s => s.sellerData.phone));
    expect(Object.isFrozen(plans[0].sellers[0].sellerData) && Object.isFrozen(plans[0].sellers[0].truth) && Object.isFrozen(plans[0].events[0])).toBe(true);
  });
  // the guard alone, never a plan: a broken guard must not use up a seed
  it('the guard refuses used and kept seeds always, those of the measurement unless allowed', () => {
    expect(REFUSED_SEEDS).toHaveLength(13);
    for (const seed of REFUSED_SEEDS) for (const development of [false, true]) expect(() => assertLinkSeed(seed, development)).toThrow('seed_refused');
    for (const seed of LINK_DEVELOPMENT_SEEDS) for (const development of [undefined, false, 'yes', 1]) expect(() => assertLinkSeed(seed, development)).toThrow('seed_refused');
    for (const seed of LINK_DEVELOPMENT_SEEDS) expect(() => assertLinkSeed(seed, true)).not.toThrow();
  });
  it('a plan asks the guard', () => {
    for (const seed of ['1', 1.5, -1, null, undefined]) expect(() => planLinks({ seed })).toThrow('seed_invalid');
  });
  it('has every class and group in each run, and mostly ordinary sellers', () => {
    for (const { sellers } of plans) {
      expect(sellers).toHaveLength(LINK_SHARES.sellers);
      expect(new Set(sellers.map(s => s.truth.role))).toEqual(new Set(['ring', 'banned', 'returning', 'junk', 'ordinary', ...HONEST_GROUPS]));
      expect(new Set(sellers.map(s => s.truth.returned).filter(Boolean))).toEqual(new Set(RETURN_CLASSES));
      expect(sellers.filter(s => s.truth.role === 'ordinary').length).toBeGreaterThan(200);
      for (const s of sellers) expect(s.truth.class).toBe(['ordinary', ...HONEST_GROUPS].includes(s.truth.role) ? 'honest' : 'fraud');
    }
  });
  it('has honest relatives, neighbours and clients of a blocked seller in each run', () => {
    for (const { sellers } of plans) for (const kind of [...MAY_KNOW_BLOCKED, 'new_tenant']) {
      const known = sellers.filter(s => s.truth.role === kind && s.truth.knowsBlocked);
      expect([kind, known.length > 0]).toEqual([kind, true]);
      for (const s of known) expect(sellers.filter(o => o.truth.group === s.truth.group && o.truth.role === 'banned')).toHaveLength(1);
    }
  });
  it('blocks a banned seller after its sign-up and before anybody else of its group applies', () => {
    for (const { events, sellers } of plans) {
      const at = new Map(events.map((e, i) => [`${e.type}:${e.sellerId}`, i]));
      expect(events.filter(e => e.type === 'signup').map(e => e.sellerId)).toEqual(sellers.map(idOf));
      const blocked = sellers.filter(s => at.has(`block:${idOf(s)}`));
      expect(blocked.filter(s => s.truth.role !== 'ring')).toEqual(sellers.filter(s => s.truth.role === 'banned'));
      for (const b of blocked) {
        const block = at.get(`block:${idOf(b)}`);
        expect(block).toBeGreaterThan(at.get(`signup:${idOf(b)}`));
        if (b.truth.role === 'banned') for (const o of sellers.filter(s => s !== b && s.truth.group === b.truth.group)) expect(at.get(`signup:${idOf(o)}`)).toBeGreaterThan(block);
      }
    }
  });
  it('rings: each member shares an account or a document with the next, in turn; they apply in any order', () => {
    const rings = groups.filter(g => g[0].truth.role === 'ring');
    expect(rings).toHaveLength(LINK_SHARES.rings.groups * SEEDS.length);
    expect(rings.every(g => g.length >= 3 && g.length <= 8)).toBe(true);
    const plain = rings.filter(g => g.every(s => s.truth.rewritten === null));
    expect(plain.length).toBeGreaterThan(3);
    let inOrder = 0;
    for (const ring of plain) {
      const steps = ring.flatMap((a, i) => ring.slice(i + 1).map((b, j) => ({ i, j: i + 1 + j, by: shared(a, b) }))).filter(s => s.by.length > 0);
      expect(steps).toHaveLength(ring.length - 1);
      const of = (i) => steps.filter(s => s.i === i || s.j === i).map(s => s.by);
      for (const i of ring.keys()) { expect([1, 2]).toContain(of(i).length); expect(new Set(of(i).map(String)).size).toBe(of(i).length); }
      for (const { by } of steps) expect([['accountNumber'], ['documentNumber']]).toContainEqual(by);
      if (steps.every(s => s.j === s.i + 1)) inOrder++;
    }
    expect(inOrder).toBeLessThan(plain.length / 2);
  });
  it('returning sellers keep what their class says and nothing else', () => {
    for (const { sellers } of plans) for (const s of sellers.filter(x => x.truth.returned)) {
      const before = sellers.find(x => idOf(x) === s.truth.predecessor);
      const { returned, kept } = s.truth;
      expect(before.truth.role).toBe('banned');
      if (before.truth.rewritten === null) expect(shared(before, s)).toEqual(returned === 'strong_detail_rewritten' ? [] : [...kept].sort());
      const allowed = { only_email_or_phone: ['email', 'phone'], only_weak_details: ['address', 'ipAddress', 'website', 'businessName'], nothing: [] }[returned] ?? ['accountNumber', 'documentNumber', 'taxId', 'businessRegistrationNumber'];
      expect(kept.every(f => allowed.includes(f))).toBe(true);
      if (KEEPS_STRONG.includes(returned)) expect(kept).toHaveLength(1); else expect(kept.length > 0).toBe(returned !== 'nothing');
    }
  });
  it('honest groups share what they are about; the size of an office or a client list varies', () => {
    const about = { joint_account: 'accountNumber', shared_phone: 'phone', shared_office: 'address', accountant: 'phone', agency: 'email', two_shops: 'documentNumber', equal_business_name: 'businessName', new_tenant: 'address' };
    expect(Object.keys(about)).toEqual([...HONEST_GROUPS]);
    for (const [kind, field] of Object.entries(about)) {
      const some = groups.filter(g => g.at(-1).truth.role === kind);
      const [low, high] = LINK_SHARES[kind].size;
      expect(some).toHaveLength(LINK_SHARES[kind].groups * SEEDS.length);
      for (const g of some) {
        expect(g.length >= low && g.length <= high).toBe(true);
        expect(new Set(g.filter(s => s.truth.rewritten === null).map(s => s.sellerData[field])).size).toBeLessThanOrEqual(1);
      }
    }
    expect(Math.max(...groups.filter(g => ['accountant', 'agency'].includes(g.at(-1).truth.role)).map(g => g.length))).toBeGreaterThan(10);
  });
  it('strangers share nothing', () => {
    for (const { sellers } of plans) for (const field of DETAILS) for (const same of Map.groupBy(sellers.filter(s => has(s, field)), s => s.sellerData[field]).values()) {
      if (same.length > 1) expect([field, new Set(same.map(s => s.truth.group)).size, same[0].truth.group !== null]).toEqual([field, 1, true]);
    }
  });
});

describe('the label', () => {
  it('stands nowhere in what is sent', () => {
    const fields = Object.keys(planSellers({ seed: 1, count: 100 }).sellers[0].sellerData);
    const words = new RegExp(['fraud', 'honest', 'ordinary', 'banned', 'returning', 'junk', '"ring"', ...HONEST_GROUPS, ...RETURN_CLASSES.slice(0, -1)].join('|'));
    for (const { sellers, runId } of plans) sellers.forEach(({ sellerData }, i) => {
      expect(Object.keys(sellerData)).toEqual(fields);
      expect(sellerData.sellerId).toBe(`SLR-${runId}-${String(i).padStart(4, '0')}`);
      expect(JSON.stringify(sellerData).toLowerCase()).not.toMatch(words);
    });
    for (const { events } of plans) for (const e of events) expect(Object.keys(e)).toEqual(['type', 'sellerId']);
  });
  it('does not show in the way a number is written: honest sellers use each way too', () => {
    const honest = new Set(all.filter(s => s.truth.class === 'honest').map(s => s.truth.rewritten).filter(Boolean));
    expect(honest).toEqual(new Set(Object.keys(REWRITINGS)));
  });
  it('does not show in what else the form says', () => {
    const share = (cls, test) => { const of = all.filter(s => s.truth.class === cls); return of.filter(test).length / of.length; };
    for (const test of [s => has(s, 'website'), s => has(s, 'businessRegistrationNumber'), s => Number(s.sellerData.businessAge) < 2, s => s.sellerData.country === 'US']) expect(Math.abs(share('honest', test) - share('fraud', test))).toBeLessThan(0.12);
  });
});
