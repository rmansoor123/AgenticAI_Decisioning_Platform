// seller plan S2 Task 3: when two sellers are linked. The random worlds are compared with a slow version that asks every
// pair of values and knows the strengths from its own list.
import { describe, it, expect } from 'vitest';
import { createRng } from '../../../ato/simulator/rng.js';
import { linksOf, blockedLinkOf, groupPartialOf, strengthOf, harmlessReasonsOf, HARMLESS_REASONS, CROWD_LIMIT, WEAK_CROWD_LIMIT } from '../rules.js';

const STRONG = ['taxId', 'bankAccount', 'document', 'register'];
const MEDIUM = ['email', 'phone'];
const WEAK = ['address', 'website', 'ip', 'businessName'];
const ALL = [...STRONG, ...MEDIUM, ...WEAK];

const print = (text) => { const [kind, value = 'a'] = text.split(':'); return { kind, fingerprint: `${kind}-${value}` }; };
const other = (sellerId, prints, over = {}) => ({ sellerId, simulated: false, blocked: false, fingerprints: prints.map(print), ...over });
/** With `blocked` for strong kinds, as the store answers. */
const countOf = (p, count, blocked = false) => ({ ...p, count, ...(STRONG.includes(p.kind) ? { blocked } : {}) });
/** Counts of 2 for every own value unless stated; `infamous`: values that a blocked seller has too. */
const ask = (own, others, { counts = {}, infamous = [], ...over } = {}) => linksOf({
  sellerId: 'S0', simulated: false, own: own.map(print), others, counts: own.map(t => countOf(print(t), counts[t] ?? 2, infamous.includes(t))), ...over,
});
const strengthFor = (kinds) => ask(kinds, [other('S1', kinds)]).links[0]?.strength ?? null;

describe('strength of a link', () => {
  it('one strong kind is a strong link, one medium kind a possible one, one weak kind none', () => {
    for (const k of STRONG) expect([k, strengthFor([k])]).toEqual([k, 'strong']);
    for (const k of MEDIUM) expect([k, strengthFor([k])]).toEqual([k, 'possible']);
    for (const k of WEAK) expect([k, strengthFor([k])]).toEqual([k, null]);
  });

  it('two different kinds: both medium are strong, everything else below strong is possible', () => {
    for (const a of ALL) for (const b of ALL.filter(k => k !== a)) {
      const expected = STRONG.includes(a) || STRONG.includes(b) || (MEDIUM.includes(a) && MEDIUM.includes(b)) ? 'strong' : 'possible';
      expect([a, b, strengthFor([a, b])]).toEqual([a, b, expected]);
    }
    expect(strengthFor(WEAK)).toBe('possible');
    expect(strengthFor(['email', ...WEAK])).toBe('possible');
  });

  it('two values of one kind count once', () => {
    expect(strengthFor(['address:a', 'address:b'])).toBe(null);
    expect(strengthFor(['email:a', 'email:b'])).toBe('possible');
    expect(ask(['email:a', 'email:b'], [other('S1', ['email:a', 'email:b'])]).links[0].kinds).toEqual(['email']);
    expect(strengthOf(['ip', 'ip'])).toBe(null);
  });

  it('compares kind and value: the same text under another kind is not shared', () => {
    const own = [{ kind: 'email', fingerprint: 'x' }];
    const r = linksOf({ sellerId: 'S0', simulated: false, own, counts: [{ ...own[0], count: 1 }], others: [other('S1', [], { fingerprints: [{ kind: 'phone', fingerprint: 'x' }] })] });
    expect(r.links).toEqual([]);
  });
});

describe('crowd rule', () => {
  it('has the limits of the spec: more than 10 sellers, weak kinds more than 5', () => {
    expect([CROWD_LIMIT, WEAK_CROWD_LIMIT]).toEqual([10, 5]);
    for (const k of [...STRONG, ...MEDIUM]) {
      expect(ask([k], [other('S1', [k])], { counts: { [k]: 10 } })).toMatchObject({ links: [{ sellerId: 'S1' }], crowds: [] });
      expect(ask([k], [other('S1', [k])], { counts: { [k]: 11 } })).toEqual({ links: [], crowds: [{ kind: k, count: 11, reason: null }] });
    }
    for (const k of WEAK) {
      expect(ask([k, 'email'], [other('S1', [k, 'email'])], { counts: { [k]: 5 } })).toMatchObject({ links: [{ kinds: ['email', k] }], crowds: [] });
      expect(ask([k, 'email'], [other('S1', [k, 'email'])], { counts: { [k]: 6 } })).toMatchObject({ links: [{ kinds: ['email'] }], crowds: [{ kind: k, count: 6 }] });
    }
  });

  it('a crowd value does not help another kind over the line', () => {
    expect(ask(['ip', 'address'], [other('S1', ['ip', 'address'])], { counts: { ip: 6 } }).links).toEqual([]);
    expect(ask(['email', 'phone'], [other('S1', ['email', 'phone'])], { counts: { phone: 11 } }).links).toMatchObject([{ strength: 'possible', kinds: ['email'] }]);
  });

  it('a second value of the kind, not shared by many, still counts', () => {
    const r = ask(['phone:a', 'phone:b'], [other('S1', ['phone:a', 'phone:b'])], { counts: { 'phone:a': 50 } });
    expect(r).toMatchObject({ links: [{ strength: 'possible', kinds: ['phone'] }], crowds: [{ kind: 'phone', count: 50 }] });
  });

  it('a count that is behind the sellers in the list is not believed', () => {
    const many = Array.from({ length: 10 }, (_, i) => other(`S${i + 1}`, ['taxId']));
    expect(ask(['taxId'], many)).toEqual({ links: [], crowds: [{ kind: 'taxId', count: 11, reason: null }] });
    expect(ask(['taxId'], many.slice(1)).links).toHaveLength(9);
  });
});

describe('a crowd cannot hide a blocked seller', () => {
  it('a strong crowd with a blocked seller is a note, without a link and without ids', () => {
    for (const k of STRONG) {
      const r = ask([k], [], { counts: { [k]: 11 }, infamous: [k] });
      expect(r).toEqual({ links: [], crowds: [{ kind: k, count: 11, reason: 'crowd_with_blocked' }] });
    }
  });
  it('below the limit it is an ordinary link and no note', () => {
    expect(ask(['taxId'], [other('S1', ['taxId'], { blocked: true })], { infamous: ['taxId'] })).toMatchObject({ links: [{ blocked: true }], crowds: [] });
  });
  it('medium and weak crowds stay without a note', () => {
    const others = Array.from({ length: 12 }, (_, i) => other(`S${i + 1}`, ['email', 'ip'], { blocked: true }));
    expect(ask(['email', 'ip'], others).crowds.map(c => [c.kind, c.reason])).toEqual([['email', null], ['ip', null]]);
  });
  it('a blocked seller in the list is enough when the count was behind', () => {
    const many = Array.from({ length: 10 }, (_, i) => other(`S${i + 1}`, ['taxId'], { blocked: i === 4 }));
    expect(ask(['taxId'], many).crowds).toEqual([{ kind: 'taxId', count: 11, reason: 'crowd_with_blocked' }]);
  });
  it('the seller itself and the other world are not that blocked seller', () => {
    const others = [other('S0', ['taxId'], { blocked: true }), other('S1', ['taxId'], { blocked: true, simulated: true })];
    expect(ask(['taxId'], others, { counts: { taxId: 11 } }).crowds[0].reason).toBe(null);
  });
  it('crowds are in the order of the kinds, the largest first within a kind', () => {
    const own = ['ip', 'taxId:a', 'email', 'taxId:b', 'taxId:c', 'bankAccount'];
    const counts = { ip: 90, 'taxId:a': 12, 'taxId:b': 30, 'taxId:c': 20, email: 80, bankAccount: 70 };
    for (const order of [own, [...own].reverse()]) {
      expect(ask(order, [], { counts }).crowds.map(c => [c.kind, c.count])).toEqual([['taxId', 30], ['taxId', 20], ['taxId', 12], ['bankAccount', 70], ['email', 80], ['ip', 90]]);
    }
    expect(ask(own.slice(1, 2).concat('taxId:b'), [], { counts: { 'taxId:a': 12, 'taxId:b': 12 }, infamous: ['taxId:b'] }).crowds.map(c => c.reason)).toEqual(['crowd_with_blocked', null]);
  });
});

describe('who is in the list', () => {
  it('never the seller itself, never a simulated seller for a real one or the reverse', () => {
    const others = [other('S0', ['taxId']), other('S1', ['taxId'], { simulated: true }), other('S2', ['taxId'])];
    expect(ask(['taxId'], others).links.map(l => [l.sellerId, l.simulated])).toEqual([['S2', false]]);
    expect(ask(['taxId'], others, { simulated: true }).links.map(l => [l.sellerId, l.simulated])).toEqual([['S1', true]]);
  });

  it('sellers of the other world do not make a crowd', () => {
    const others = [...Array.from({ length: 20 }, (_, i) => other(`X${i}`, ['taxId'], { simulated: true })), other('S1', ['taxId'])];
    expect(ask(['taxId'], others)).toMatchObject({ links: [{ sellerId: 'S1' }], crowds: [] });
  });

  it('puts several rows of one seller together; blocked in one of them is blocked', () => {
    const r = ask(['email', 'phone'], [other('S1', ['phone'], { blocked: true }), other('S1', ['email'])]);
    expect(r.links).toEqual([{ sellerId: 'S1', strength: 'strong', kinds: ['email', 'phone'], reasons: ['family_accountant_or_agency'], blocked: true, simulated: false, current: true }]);
  });

  it('no details, no links', () => {
    expect(ask([], [other('S1', ['taxId'])])).toEqual({ links: [], crowds: [] });
    expect(ask(['taxId'], [])).toEqual({ links: [], crowds: [] });
  });
});

describe('details that were changed since', () => {
  const old = (text) => ({ ...print(text), current: false });
  const link = (own, theirs) => linksOf({ sellerId: 'S0', simulated: false, own, others: [other('S1', [], { fingerprints: theirs })], counts: own.map(({ kind, fingerprint }) => countOf({ kind, fingerprint }, 2)) }).links[0];
  it('count as before and are said, whoever of the two changed them', () => {
    expect(link([print('taxId')], [old('taxId')])).toMatchObject({ strength: 'strong', kinds: ['taxId'], current: false });
    expect(link([old('taxId')], [print('taxId')])).toMatchObject({ strength: 'strong', current: false });
    expect(link([print('taxId')], [print('taxId')]).current).toBe(true);
  });
  it('current means as strong without the old details', () => {
    expect(link([print('taxId'), print('ip')], [print('taxId'), old('ip')]).current).toBe(true);
    expect(link([print('email'), print('phone')], [print('email'), old('phone')])).toMatchObject({ strength: 'strong', current: false });
    expect(link([old('email:a'), print('email:b')], [print('email:a'), print('email:b')]).current).toBe(true);
  });
  it('a value that is old in one entry and current in another is current', () => {
    for (const theirs of [[old('taxId'), print('taxId')], [print('taxId'), old('taxId')]]) expect(link([print('taxId')], theirs).current).toBe(true);
  });
});

describe('harmless reasons', () => {
  it('are codes by kind, one for every kind', () => {
    expect(HARMLESS_REASONS).toEqual({
      taxId: 'same_owner', bankAccount: 'joint_account_or_same_owner', document: 'same_owner', register: 'same_owner',
      email: 'family_accountant_or_agency', phone: 'family_accountant_or_agency',
      address: 'shared_building', website: 'shared_provider_or_place', ip: 'shared_provider_or_place', businessName: 'common_name',
    });
    expect(Object.keys(HARMLESS_REASONS)).toEqual(ALL);
  });
  it('each is told once, in the order of the kinds', () => {
    expect(harmlessReasonsOf(['businessName', 'ip', 'phone', 'website', 'email', 'bankAccount'])).toEqual(['joint_account_or_same_owner', 'family_accountant_or_agency', 'shared_provider_or_place', 'common_name']);
    expect(harmlessReasonsOf(['document', 'taxId'])).toEqual(['same_owner']);
  });
});

describe('answers that cannot be read', () => {
  const good = () => ({ sellerId: 'S0', simulated: false, own: [print('taxId')], others: [other('S1', ['taxId'])], counts: [countOf(print('taxId'), 2)] });
  const secret = 'DE-SECRET-1';
  const bad = {
    'no input': () => undefined,
    'no sellerId': () => ({ ...good(), sellerId: ' ' }),
    'world not stated': () => ({ ...good(), simulated: undefined }),
    'own is no list': () => ({ ...good(), own: null }),
    'unknown kind': () => ({ ...good(), own: [{ kind: secret, fingerprint: 'x' }] }),
    'kind of the prototype': () => ({ ...good(), own: [{ kind: 'toString', fingerprint: 'x' }] }),
    'current as text': () => ({ ...good(), own: [{ ...print('taxId'), current: 'no' }] }),
    'empty fingerprint': () => ({ ...good(), own: [{ kind: 'taxId', fingerprint: '' }] }),
    'others is null': () => ({ ...good(), others: null }),
    'a hole in others': () => ({ ...good(), others: new Array(1) }),
    'other without id': () => ({ ...good(), others: [other(undefined, ['taxId'])] }),
    'other whose world is not known': () => ({ ...good(), others: [other('S1', ['taxId'], { simulated: null })] }),
    'other of whom blocked is not known': () => ({ ...good(), others: [other('S1', ['taxId'], { blocked: undefined })] }),
    'no counts': () => ({ ...good(), counts: undefined }),
    'a count is missing': () => ({ ...good(), counts: [] }),
    'a count as text': () => ({ ...good(), counts: [{ ...countOf(print('taxId'), 2), count: '2' }] }),
    'a strong count that does not say whether somebody is blocked': () => ({ ...good(), counts: [{ ...print('taxId'), count: 2 }] }),
  };
  for (const [name, make] of Object.entries(bad)) {
    it(`refuses: ${name}`, () => {
      let error;
      try { linksOf(make()); } catch (e) { error = e; }
      expect(error?.code).toBe('links_input_invalid');
      expect(error.message).not.toContain(secret);
    });
  }
  it('accepts the unchanged input', () => { expect(linksOf(good()).links).toHaveLength(1); });
});

describe('blockedLinkOf', () => {
  const link = (strength, blocked, kinds = strength === 'strong' ? ['taxId'] : ['email']) => ({ sellerId: 'S1', strength, blocked, kinds });
  const member = (kinds, step = 1) => ({ sellerId: 'S1', step, blocked: true, via: { sellerId: 'S0', kinds } });
  const crowd = (reason) => ({ kind: 'taxId', count: 11, reason });
  const group = (over = {}) => ({ status: 'done', members: [], steps: 0, tooLarge: false, nearestBlocked: null, missing: 0, partial: false, ...over });
  const of = (links, g = group(), crowds = [], partial = false) => blockedLinkOf({ links, group: g, crowds, partial });

  it('one strong step is linked, a possible link or two steps is near, three steps is nothing', () => {
    expect(of([link('strong', true)])).toBe('linked_to_blocked');
    expect(of([link('possible', true)])).toBe('near_blocked');
    expect(of([link('strong', false), link('possible', false)])).toBe(null);
    expect(of([], group({ nearestBlocked: 1, members: [member(['taxId'])] }))).toBe('linked_to_blocked');
    expect(of([], group({ nearestBlocked: 2 }))).toBe('near_blocked');
    expect(of([], group({ nearestBlocked: 3 }))).toBe(null);
    expect(of([link('possible', true), link('strong', true)], group({ nearestBlocked: 2 }))).toBe('linked_to_blocked');
  });

  it('needs a shared strong kind: relatives and accountants share e-mail and phone', () => {
    const family = ['email', 'phone'];
    expect(of([link('strong', true, family)])).toBe('near_blocked');
    expect(of([link('strong', true, [...family, 'address', 'ip'])])).toBe('near_blocked');
    expect(of([link('strong', true, ['bankAccount', ...family])])).toBe('linked_to_blocked');
    expect(of([], group({ nearestBlocked: 1, members: [member(family)] }))).toBe('near_blocked');
    expect(of([], group({ nearestBlocked: 1, members: [member(family), member(['taxId'], 2)] }))).toBe('near_blocked');
    // the first step was too large: its members are not listed, the links decide
    expect(of([], group({ nearestBlocked: 1, tooLarge: true }))).toBe('near_blocked');
  });

  it('own details that were read in part never read as "no", but what was found counts', () => {
    for (const [g, partial] of [[group(), true], [group(), undefined]]) {
      expect(blockedLinkOf({ links: [link('strong', false)], group: g, crowds: [], partial })).toBe('unavailable');
      expect(blockedLinkOf({ links: [link('strong', true)], group: g, crowds: [], partial })).toBe('linked_to_blocked');
      expect(blockedLinkOf({ links: [], group: g, crowds: [crowd('crowd_with_blocked')], partial })).toBe('near_blocked');
    }
    expect(of([], group({ partial: true, nearestBlocked: 2 }))).toBe('near_blocked');
  });

  it('a strong crowd with a blocked seller is near, never linked', () => {
    expect(of([], group(), [crowd(null), crowd('crowd_with_blocked')])).toBe('near_blocked');
    expect(of([], group(), [crowd(null)])).toBe(null);
    expect(of([], group({ status: 'unavailable' }), [crowd('crowd_with_blocked')])).toBe('near_blocked');
    expect(of([link('strong', true)], group(), [crowd('crowd_with_blocked')])).toBe('linked_to_blocked');
  });

  it('a wider circle that is not complete leaves the answer as it is and is told beside it', () => {
    const none = group({ status: 'unavailable' });
    for (const g of [none, undefined, group({ partial: true }), group({ partial: undefined }), group({ tooLarge: true })]) {
      expect(blockedLinkOf({ links: [link('strong', false)], crowds: [], partial: false, group: g })).toBe(null);
      expect(groupPartialOf(g)).toBe(true);
    }
    expect(groupPartialOf(group())).toBe(false);
    for (const links of [undefined, null, 'x']) expect(blockedLinkOf({ links, crowds: [], group: group(), partial: false })).toBe('unavailable');
    expect(blockedLinkOf({ links: [], group: group(), partial: false })).toBe('unavailable'); // the crowds were forgotten
    expect(of([link('strong', true)], none)).toBe('linked_to_blocked');
    expect(of([link('possible', true)], none)).toBe('near_blocked');
  });
});

describe('random worlds', () => {
  /** Slow: for every other seller and kind, looks for a value in both lists that few sellers of the world have. */
  function slow(world, me) {
    const mates = world.filter(s => s.simulated === me.simulated);
    const has = (s, kind, v) => s.prints.some(p => p.kind === kind && p.fingerprint === v);
    const owners = (kind, v) => mates.filter(s => has(s, kind, v)).length;
    const blockedWith = (p) => mates.some(s => s.id !== me.id && s.blocked && has(s, p.kind, p.fingerprint));
    const few = (kind, v) => owners(kind, v) <= (WEAK.includes(kind) ? 5 : 10);
    const links = [];
    for (const s of mates) {
      if (s.id === me.id) continue;
      const kinds = ALL.filter(kind => me.prints.some(p => p.kind === kind && has(s, kind, p.fingerprint) && few(kind, p.fingerprint)));
      const n = (list) => kinds.filter(k => list.includes(k)).length;
      const strength = n(STRONG) >= 1 || n(MEDIUM) === 2 ? 'strong' : n(MEDIUM) === 1 || n(WEAK) >= 2 ? 'possible' : null;
      if (strength) links.push(`${s.id}/${strength}/${[...kinds].sort()}/${s.blocked}`);
    }
    const crowds = me.prints.filter(p => !few(p.kind, p.fingerprint)).map(p => `${p.kind}/${owners(p.kind, p.fingerprint)}/${STRONG.includes(p.kind) && blockedWith(p) ? 'crowd_with_blocked' : null}`);
    const direct = links.filter(l => l.endsWith('/true'));
    const near = direct.length > 0 || crowds.some(c => c.endsWith('blocked'));
    const verdict = direct.some(l => STRONG.some(k => l.split('/')[2].split(',').includes(k))) ? 'linked_to_blocked' : near ? 'near_blocked' : null;
    return { links: links.sort(), crowds: crowds.sort(), verdict };
  }

  it('agrees with the slow version, whatever the order of the input', () => {
    const rng = createRng('seller-links-rules-7');
    const seen = { strong: 0, possible: 0, weakCrowds: 0, otherCrowds: 0, infamousCrowds: 0 };
    for (let w = 0; w < 1500; w++) {
      const size = rng.int(2, 40), values = rng.pick([1, 1, 2, 3, 12]);
      const world = Array.from({ length: size }, (_, i) => {
        const prints = new Map();
        for (let n = rng.int(0, 8); n > 0; n--) { const p = print(`${rng.pick(ALL)}:${rng.int(1, values)}`); prints.set(p.fingerprint, p); }
        return { id: `S${i}`, simulated: rng.chance(0.2), blocked: rng.chance(0.2), prints: [...prints.values()] };
      });
      const me = world[0];
      const input = () => ({
        sellerId: me.id, simulated: me.simulated, own: rng.shuffle(me.prints),
        others: rng.shuffle(world).map(s => ({ sellerId: s.id, simulated: s.simulated, blocked: s.blocked, fingerprints: rng.shuffle(s.prints) })),
        counts: rng.shuffle(me.prints).map(p => {
          const holders = world.filter(s => s.simulated === me.simulated && s.prints.some(q => q.fingerprint === p.fingerprint));
          return countOf(p, holders.length, holders.some(s => s !== me && s.blocked));
        }),
      });
      const result = linksOf(input());
      expect({
        links: result.links.map(l => `${l.sellerId}/${l.strength}/${[...l.kinds].sort()}/${l.blocked}`).sort(),
        crowds: result.crowds.map(c => `${c.kind}/${c.count}/${c.reason}`).sort(),
        verdict: blockedLinkOf({ ...result, partial: false, group: { status: 'done', members: [], nearestBlocked: null, partial: false } }),
      }).toEqual(slow(world, me));
      expect(linksOf(input())).toEqual(result);
      for (const l of result.links) { expect(l.reasons.length).toBeGreaterThan(0); expect(Object.values(HARMLESS_REASONS)).toEqual(expect.arrayContaining(l.reasons)); seen[l.strength]++; }
      for (const c of result.crowds) seen[c.reason ? 'infamousCrowds' : WEAK.includes(c.kind) ? 'weakCrowds' : 'otherCrowds']++;
    }
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(50);
  });
});
