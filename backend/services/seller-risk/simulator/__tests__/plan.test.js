// seller plan S1 Task 4: the seeded plan. Seeds 5101-5106 and seeds under 100 only.
import { describe, it, expect } from 'vitest';
import { planSellers, assertSeed, COUNT_LIMITS } from '../plan.js';
import { FRAUD_KINDS, LOOKALIKE_KINDS, COUNTRIES, MAILBOXES, SANCTIONED_NAMES, SURNAMES, SHARES } from '../catalog.js';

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

  it('shares a document or tax number only when a banned seller returns, and nothing by accident', () => {
    for (const s of byId.values()) for (const l of s.truth.attributes.links) {
      expect(byId.get(l.sellerId).truth.kind).toBe(s.truth.kind);
      if (s.truth.kind === 'ordinary') expect(l.fields).toEqual(['accountHolderName']);
      else expect(['returning_banned', 'family_address', 'shared_office']).toContain(s.truth.kind);
      if (l.fields.some(f => ['documentNumber', 'taxId'].includes(f))) expect(s.truth.kind).toBe('returning_banned');
    }
  });

  it('has a few honest namesakes in every run', () => {
    for (const { sellers } of devPlans) {
      const namesakes = sellers.filter(s => s.truth.kind === 'ordinary' && s.truth.attributes.links.length > 0).length;
      expect(namesakes >= 2 && namesakes <= 6).toBe(true);
    }
  });

  it('uses numbers that were never given out where this is known', () => {
    for (const { sellerData: d, truth } of wide) {
      expect(d.taxId).toMatch(/^TAX-00-\d{7}$/);
      if (d.country === 'US' && d.documentType === 'NATIONAL_ID' && !truth.attributes.documentForeign) expect(d.documentNumber).toMatch(truth.attributes.mistyped ? /^9\d{8}$/ : /^9\d\d00\d{4}$/);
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

describe('fraud and honest sellers look alike (seeds 1-99)', () => {
  const shape = (v) => v.replace(/\d/g, '9').replace(/[A-Z]/g, 'A').replace(/[a-z]+/g, 'a');
  const mailbox = (d) => d.email.split('@')[0];
  /** Whose name the mailbox has, as far as one can tell from what is sent. */
  const mailboxOwner = (d) => {
    if (MAILBOXES.includes(mailbox(d))) return 'nobody';
    const [first, last] = d.accountHolderName.toLowerCase().replace('-', '').split(' ');
    return [`${first}.${last}`, `${first[0]}.${last}`, first].includes(mailbox(d).replace(/\d+$/, '')) ? 'holder' : 'other';
  };
  const VIEWS = {
    country: d => d.country, category: d => d.businessCategory, age: d => d.businessAge, registeredIn: d => d.businessRegistrationNumber.slice(4, 8),
    company: d => String(d.businessRegistrationNumber !== ''), nameEnd: d => d.businessName.split(' ').at(-1), documentType: d => d.documentType,
    documentShape: d => shape(d.documentNumber), bankName: d => d.bankName, routingShape: d => shape(d.routingNumber), phoneCode: d => d.phone.split('-')[0],
    mailDomain: d => (d.website && d.email.endsWith(d.website.slice(8)) ? 'own' : d.email.split('@')[1]), mailShape: d => shape(mailbox(d)), mailboxOwner,
    firstName: d => d.accountHolderName.split(' ')[0], surname: d => d.accountHolderName.split(' ')[1], city: d => d.address.split(', ')[1],
    street: d => d.address.split(', ')[0].replace(/^\d+ /, ''), website: d => String(d.website !== ''), ipRange: d => d.ipAddress.slice(0, 6),
  };
  /** What a kind is really about (header of plan.js); only here a single kind may differ. */
  const ABOUT = {
    new_sole_trader: ['company', 'nameEnd', 'age', 'registeredIn'], shell_company: ['company', 'nameEnd', 'age', 'registeredIn'],
    unusual_document: ['documentShape'], name_changed: ['mailboxOwner'],
  };
  /** Sellers of these kinds come in groups that share things, so there is more chance in their shares. */
  const GROUPED = { returning_banned: 1.5, family_address: 1.7, shared_office: 1.7 };

  /** Fraud kinds other than shells are a little less often companies, on purpose, so that all fraud together is not (SHARES.company). */
  const FEWER = SHARES.company.honest - SHARES.company.fraud;
  /** The extra room for one value: all of it for "no company", for a year only its part of the companies. */
  const onPurpose = (name, value, share) => {
    if (name === 'company' || (name === 'registeredIn' && value === '')) return FEWER;
    return name === 'registeredIn' ? share * FEWER / SHARES.company.honest : 0;
  };

  /** Every value whose share differs from that of the honest sellers by more than 5 standard errors, and by a fifth of the share. */
  function differences(list, honest, spread, names, extra = () => 0) {
    const found = [];
    for (const name of names) {
      const [some, base] = [list, honest].map(x => countBy(x, s => s.seen[name]));
      for (const v of new Set([...some.keys(), ...base.keys()])) {
        const share = Math.max((base.get(v) ?? 0) / honest.length, 1 / list.length);
        const limit = Math.max(0.2 * share, 5 * spread * Math.sqrt(share * (1 - share) / list.length)) + extra(name, v, share);
        if (Math.abs((some.get(v) ?? 0) / list.length - share) > limit) found.push(`${name}:${v}`);
      }
    }
    return found;
  }
  function unfair(sellers, names = Object.keys(VIEWS)) {
    const honest = sellers.filter(s => !isFraud(s));
    const found = differences(sellers.filter(isFraud), honest, 1, names).map(x => `fraud ${x}`);
    for (const kind of [...FRAUD_KINDS, ...LOOKALIKE_KINDS]) {
      const own = differences(sellers.filter(s => s.truth.kind === kind), honest, GROUPED[kind] ?? 1, names, onPurpose);
      found.push(...own.filter(x => !(ABOUT[kind] ?? []).includes(x.split(':')[0])).map(x => `${kind} ${x}`));
    }
    return found;
  }
  const many = Array.from({ length: 99 }, (_, i) => planSellers({ seed: i + 1, count: 400 })).flatMap(p => p.sellers.map((s, position) => (
    { ...s, position, seen: Object.fromEntries(Object.entries(VIEWS).map(([name, view]) => [name, view(s.sellerData)])) })));
  /** The same sellers, but every n-th of those chosen (k of n) says it is in one country. */
  const moved = (chosen, k, n, country) => {
    let i = 0;
    return many.map(s => (chosen(s) && i++ % n < k ? { ...s, seen: { ...s.seen, country } } : s));
  };

  it('no value is more common among fraudsters or in one kind', () => {
    expect(unfair(many)).toEqual([]);
  });

  it('would notice 40 % of the stolen identities in one country, or 4 % of all fraud', () => {
    for (const { code } of COUNTRIES) {
      expect(unfair(moved(s => s.truth.kind === 'stolen_identity', 2, 5, code), ['country'])).toContain(`stolen_identity country:${code}`);
      expect(unfair(moved(isFraud, 1, 25, code), ['country'])).toContain(`fraud country:${code}`);
    }
  });

  it('would notice one kind that registered in one year more often', () => {
    let i = 0;
    const same = many.map(s => (s.truth.kind === 'stolen_identity' && s.truth.isCompany && i++ % 10 === 0 ? { ...s, seen: { ...s.seen, registeredIn: '2016' } } : s));
    expect(unfair(same, ['registeredIn'])).toContain('stolen_identity registeredIn:2016');
  });

  it('gives nothing away by the length of a text or the place in the list', () => {
    const [fraud, honest] = [many.filter(isFraud), many.filter(s => !isFraud(s))];
    const mean = (list, of) => list.reduce((sum, s) => sum + of(s), 0) / list.length;
    for (const field of FORM_FIELDS.filter(k => typeof many[0].sellerData[k] === 'string')) {
      expect([field, Math.abs(mean(fraud, s => s.sellerData[field].length) - mean(honest, s => s.sellerData[field].length)) < 0.3]).toEqual([field, true]);
    }
    expect(Math.abs(mean(fraud, s => s.position) - mean(honest, s => s.position))).toBeLessThan(7);
  });
});
