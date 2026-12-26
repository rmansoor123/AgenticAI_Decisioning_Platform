// seller plan S1 Task 4: the seeded plan. Seeds 5101-5106 and seeds under 100 only.
import { describe, it, expect } from 'vitest';
import { planSellers, assertSeed, COUNT_LIMITS } from '../plan.js';
import { FRAUD_KINDS, LOOKALIKE_KINDS, COUNTRIES, CATEGORIES, SANCTIONED_NAMES, SURNAMES } from '../catalog.js';

const DEV = [5101, 5102, 5103, 5104, 5105, 5106];
const devPlans = DEV.map(seed => planSellers({ seed, count: 200 }));
const wide = Array.from({ length: 20 }, (_, i) => planSellers({ seed: i + 1, count: 200 })).flatMap(p => p.sellers.map((s, position) => ({ ...s, position })));
const isFraud = (s) => s.truth.class === 'fraud';
const FORM_FIELDS = ['sellerId', 'businessName', 'businessCategory', 'businessRegistrationNumber', 'businessAge', 'taxId', 'email', 'phone', 'country', 'address',
  'documentType', 'documentNumber', 'bankName', 'accountNumber', 'routingNumber', 'accountHolderName', 'ipAddress', 'website', 'kycVerified', 'bankVerified'];
const abaValid = (n) => /^\d{9}$/.test(n) && [...n].reduce((sum, d, i) => sum + Number(d) * [3, 7, 1][i % 3], 0) % 10 === 0;
const countBy = (list, key) => list.reduce((m, s) => m.set(key(s), (m.get(key(s)) ?? 0) + 1), new Map());

describe('planSellers', () => {
  it('gives the same plan for the same seed and another for another seed', () => {
    expect(planSellers({ seed: 5101, count: 200 })).toEqual(devPlans[0]);
    expect(devPlans[1].sellers[0].sellerData).not.toEqual(devPlans[0].sellers[0].sellerData);
  });

  it('has the asked number of sellers, at least 4 of each kind, and mostly ordinary ones', () => {
    for (const { sellers } of devPlans) {
      expect(sellers).toHaveLength(200);
      const kinds = countBy(sellers, s => s.truth.kind);
      for (const kind of [...FRAUD_KINDS, ...LOOKALIKE_KINDS]) expect([kind, kinds.get(kind) >= 4]).toEqual([kind, true]);
      expect(sellers.filter(s => s.truth.kind === 'returning_banned' && s.truth.attributes.bannedBefore).length).toBeGreaterThanOrEqual(4);
      expect(kinds.get('ordinary')).toBeGreaterThan(100);
      expect(new Set(sellers.map(s => s.sellerData.sellerId)).size).toBe(200);
      for (const s of sellers) expect(s.truth.class).toBe(FRAUD_KINDS.includes(s.truth.kind) ? 'fraud' : 'honest');
    }
  });

  it('sends only the fields of the form, always in the same order, without a label', () => {
    for (const { sellers } of devPlans) for (const { sellerData, truth } of sellers) {
      expect(Object.keys(sellerData)).toEqual(FORM_FIELDS);
      expect(Object.keys(truth)).toEqual(['class', 'kind', 'isCompany', 'attributes']);
      const text = JSON.stringify(sellerData).toLowerCase();
      for (const word of [...FRAUD_KINDS, ...LOOKALIKE_KINDS, 'fraud', 'honest', 'ordinary', 'banned']) expect(text).not.toContain(word);
      expect([sellerData.kycVerified, sellerData.bankVerified]).toEqual([false, false]);
      expect(sellerData.businessRegistrationNumber !== '').toBe(truth.isCompany);
    }
  });

  it('uses only reserved phone numbers, e-mail domains and addresses of the internet', () => {
    const reserved = /^\+1-\d{3}-555-01\d\d$|^\+44-(20-7946|113-496|161-496|117-496)-0\d{3}$|^\+49-(30-23125|40-66969|89-99998)-\d{3}$|^\+33-1-99-00-\d\d-\d\d$|^\+61-2-5550-\d{4}$/;
    for (const { sellerData: d } of wide) {
      expect(d.phone).toMatch(reserved);
      expect(d.email).toMatch(/^[a-z0-9.]+@[a-z0-9-]+\.example$/);
      if (d.website) expect(d.website).toMatch(/^https:\/\/[a-z0-9-]+\.example$/);
      expect(d.ipAddress).toMatch(/^198\.1[89]\.\d{1,3}\.\d{1,3}$/);
    }
  });

  it('writes bank codes with a valid checksum in the US, except where the number was mistyped', () => {
    for (const { sellerData: d, truth } of wide.filter(s => s.sellerData.country === 'US')) {
      expect([d.routingNumber, abaValid(d.routingNumber)]).toEqual([d.routingNumber, truth.attributes.mistyped !== 'routingNumber']);
    }
  });

  it('keeps sanctioned names on the list of the run and out of what sellers send', () => {
    for (const plan of devPlans) {
      const fronts = plan.sellers.filter(s => s.truth.kind === 'sanctioned_front');
      for (const s of fronts) expect(plan.sanctionsList).toContain(s.truth.attributes.hiddenOwner);
      for (const s of plan.sellers) {
        if (s.truth.kind !== 'sanctioned_front') expect(s.truth.attributes.hiddenOwner).toBeNull();
        for (const name of plan.sanctionsList) expect(JSON.stringify(s.sellerData)).not.toContain(name);
      }
    }
    expect(SANCTIONED_NAMES.some(n => SURNAMES.some(x => n.endsWith(x)))).toBe(false);
  });

  it('refuses held-out seeds unless they are allowed, and bad arguments', () => {
    for (const seed of [5201, 5202, 5203, 5204, 5205, 5206]) {
      expect(() => planSellers({ seed, count: 200 })).toThrow('seed_held_out');
      expect(() => planSellers({ seed, count: 200, allowHeldOut: 'yes' })).toThrow('seed_held_out');
    }
    // the check alone: a held-out plan is not made in S1
    expect(() => assertSeed(5201, true)).not.toThrow();
    for (const seed of ['5201', 1.5, -1, null, undefined]) expect(() => planSellers({ seed, count: 200 })).toThrow('seed_invalid');
    for (const count of [COUNT_LIMITS.min - 1, COUNT_LIMITS.max + 1, 150.5, '200', undefined]) expect(() => planSellers({ seed: 1, count })).toThrow('count_out_of_range');
  });

  it('works at both ends of the size range', () => {
    for (const count of [COUNT_LIMITS.min, COUNT_LIMITS.max]) {
      const { sellers } = planSellers({ seed: 2, count });
      expect(sellers).toHaveLength(count);
      expect(new Set(sellers.map(s => s.truth.kind)).size).toBe(FRAUD_KINDS.length + LOOKALIKE_KINDS.length + 1);
    }
  });

  it('is frozen', () => {
    expect(Object.isFrozen(devPlans[0].sellers[0].sellerData)).toBe(true);
    expect(Object.isFrozen(devPlans[0].sellers[0].truth.attributes)).toBe(true);
  });
});

describe('sellers that share something', () => {
  const byId = new Map(devPlans.flatMap(p => p.sellers).map(s => [s.sellerData.sellerId, s]));
  const linked = (kind) => [...byId.values()].filter(s => s.truth.kind === kind);

  it('states exactly the values two sellers have in common', () => {
    for (const { sellers } of devPlans) for (const field of ['phone', 'address', 'accountNumber', 'documentNumber', 'taxId', 'ipAddress', 'email', 'accountHolderName', 'businessName']) {
      for (const s of sellers) {
        const same = sellers.filter(o => o !== s && o.sellerData[field] === s.sellerData[field]).map(o => o.sellerData.sellerId).sort();
        const stated = s.truth.attributes.links.filter(l => l.fields.includes(field)).map(l => l.sellerId).sort();
        expect([field, stated]).toEqual([field, same]);
      }
    }
  });

  it('shares a document, a tax number or a full name only when a banned seller returns, and nothing by accident', () => {
    for (const s of byId.values()) for (const l of s.truth.attributes.links) {
      expect(['returning_banned', 'family_address', 'shared_office']).toContain(s.truth.kind);
      expect(byId.get(l.sellerId).truth.kind).toBe(s.truth.kind);
      if (l.fields.some(f => ['documentNumber', 'taxId', 'accountHolderName'].includes(f))) expect(s.truth.kind).toBe('returning_banned');
    }
  });

  it('puts the banned seller before the one who returns, sharing different things', () => {
    const returned = linked('returning_banned').filter(s => s.truth.attributes.bannedBefore);
    expect(linked('returning_banned')).toHaveLength(returned.length * 2);
    for (const s of returned) {
      const [link] = s.truth.attributes.links;
      const first = byId.get(link.sellerId);
      expect(first.truth).toMatchObject({ kind: 'returning_banned', attributes: { bannedBefore: false } });
      expect(first.sellerData.sellerId < s.sellerData.sellerId).toBe(true);
    }
    expect(new Set(returned.map(s => s.truth.attributes.links[0].fields.join())).size).toBeGreaterThanOrEqual(6);
  });

  it('lets honest families and offices share an address, and some of them a phone, a connection or an account', () => {
    const seen = new Set();
    for (const kind of ['family_address', 'shared_office']) for (const s of linked(kind)) {
      expect(s.truth.attributes.links.length).toBeGreaterThan(0);
      for (const l of s.truth.attributes.links) {
        expect(byId.get(l.sellerId).truth.class).toBe('honest');
        expect(l.fields).toContain('address');
        l.fields.forEach(f => seen.add(f));
      }
    }
    for (const f of ['phone', 'ipAddress', 'accountNumber']) expect(seen).toContain(f);
  });
});

describe('fraud and honest sellers look alike (20 seeds)', () => {
  const [fraud, honest] = [wide.filter(isFraud), wide.filter(s => !isFraud(s))];
  const shape = (v) => v.replace(/\d/g, '9').replace(/[A-Z]/g, 'A').replace(/[a-z]+/g, 'a');
  const VIEWS = {
    country: d => d.country, category: d => d.businessCategory, age: d => d.businessAge, documentType: d => d.documentType, bankName: d => d.bankName,
    mailDomain: d => (d.website && d.email.endsWith(d.website.slice(8)) ? 'own' : d.email.split('@')[1]), mailShape: d => shape(d.email.split('@')[0]),
    firstName: d => d.accountHolderName.split(' ')[0], surname: d => d.accountHolderName.split(' ')[1], city: d => d.address.split(', ')[1],
    street: d => d.address.split(', ')[0].replace(/^\d+ /, ''), documentShape: d => shape(d.documentNumber), routingShape: d => shape(d.routingNumber),
    accountShape: d => shape(d.accountNumber), company: d => d.businessRegistrationNumber !== '', website: d => d.website !== '', phoneCode: d => d.phone.split('-')[0],
    nameEnd: d => d.businessName.split(' ').at(-1),
  };

  for (const [name, view] of Object.entries(VIEWS)) {
    it(`gives nothing away by ${name}`, () => {
      const [f, h] = [fraud, honest].map(list => countBy(list, s => view(s.sellerData)));
      const values = new Set([...f.keys(), ...h.keys()]);
      for (const v of values) {
        const [nf, nh] = [f.get(v) ?? 0, h.get(v) ?? 0];
        expect([v, Math.abs(nf / fraud.length - nh / honest.length) < 0.06]).toEqual([v, true]);
        if (nf + nh >= 60) expect([v, nf > 0 && nh > nf * 0.8]).toEqual([v, true]);
      }
    });
  }

  it('gives nothing away by the length of a text or the place in the list', () => {
    const mean = (list, of) => list.reduce((sum, s) => sum + of(s), 0) / list.length;
    for (const field of FORM_FIELDS.filter(k => typeof wide[0].sellerData[k] === 'string')) {
      expect([field, Math.abs(mean(fraud, s => s.sellerData[field].length) - mean(honest, s => s.sellerData[field].length)) < 0.8]).toEqual([field, true]);
    }
    expect(Math.abs(mean(fraud, s => s.position) - mean(honest, s => s.position))).toBeLessThan(10);
  });

  it('spreads every kind over the countries and categories', () => {
    for (const kind of [...FRAUD_KINDS, ...LOOKALIKE_KINDS]) {
      const some = wide.filter(s => s.truth.kind === kind);
      expect([kind, new Set(some.map(s => s.sellerData.country)).size >= COUNTRIES.length - 2]).toEqual([kind, true]);
      expect([kind, new Set(some.map(s => s.sellerData.businessCategory)).size >= CATEGORIES.length - 3]).toEqual([kind, true]);
    }
  });
});
