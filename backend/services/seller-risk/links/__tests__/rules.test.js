// seller plan S2 Task 3: when two sellers are linked. The random worlds are compared with a slow version that asks every
// pair of values and knows the strengths from its own list.
import { describe, it, expect } from 'vitest';
import { createRng } from '../../../ato/simulator/rng.js';
import { linksOf, blockedLinkOf, strengthOf, harmlessReasonOf, HARMLESS_REASONS, CROWD_LIMIT, WEAK_CROWD_LIMIT } from '../rules.js';

const STRONG = ['taxId', 'bankAccount', 'document', 'register'];
const MEDIUM = ['email', 'phone'];
const WEAK = ['address', 'website', 'ip', 'businessName'];
const ALL = [...STRONG, ...MEDIUM, ...WEAK];

const print = (text) => { const [kind, value = 'a'] = text.split(':'); return { kind, fingerprint: `${kind}-${value}` }; };
const other = (sellerId, prints, over = {}) => ({ sellerId, simulated: false, blocked: false, fingerprints: prints.map(print), ...over });
/** Counts of 2 for every own value unless stated. */
const ask = (own, others, { counts = {}, ...over } = {}) => linksOf({
  sellerId: 'S0', simulated: false, own: own.map(print), others, counts: own.map(t => ({ ...print(t), count: counts[t] ?? 2 })), ...over,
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
      expect(ask([k], [other('S1', [k])], { counts: { [k]: 11 } })).toEqual({ links: [], crowds: [{ kind: k, count: 11 }] });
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
    expect(ask(['taxId'], many)).toEqual({ links: [], crowds: [{ kind: 'taxId', count: 11 }] });
    expect(ask(['taxId'], many.slice(1)).links).toHaveLength(9);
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
    expect(r.links).toEqual([{ sellerId: 'S1', strength: 'strong', kinds: ['email', 'phone'], reason: 'family_or_adviser', blocked: true, simulated: false, current: true }]);
  });

  it('no details, no links', () => {
    expect(ask([], [other('S1', ['taxId'])])).toEqual({ links: [], crowds: [] });
    expect(ask(['taxId'], [])).toEqual({ links: [], crowds: [] });
  });
});

describe('details that were changed since', () => {
  const old = (text) => ({ ...print(text), current: false });
  const link = (own, theirs) => linksOf({ sellerId: 'S0', simulated: false, own, others: [other('S1', [], { fingerprints: theirs })], counts: own.map(({ kind, fingerprint }) => ({ kind, fingerprint, count: 2 })) }).links[0];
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

describe('harmless reason', () => {
  it('is a code by the strongest kind, on every link', () => {
    expect(HARMLESS_REASONS).toEqual({ strong: 'same_owner_two_shops', medium: 'family_or_adviser', weak: 'shared_place_or_provider' });
    expect(harmlessReasonOf(['email', 'document', 'ip'])).toBe('same_owner_two_shops');
    expect(harmlessReasonOf(['ip', 'email'])).toBe('family_or_adviser');
    expect(harmlessReasonOf(['ip', 'address'])).toBe('shared_place_or_provider');
  });
});

describe('answers that cannot be read', () => {
  const good = () => ({ sellerId: 'S0', simulated: false, own: [print('taxId')], others: [other('S1', ['taxId'])], counts: [{ ...print('taxId'), count: 2 }] });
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
    'a count as text': () => ({ ...good(), counts: [{ ...print('taxId'), count: '2' }] }),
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
  const link = (strength, blocked) => ({ sellerId: 'S1', strength, blocked });
  const group = (over = {}) => ({ status: 'done', members: [], steps: 0, tooLarge: false, nearestBlocked: null, ...over });
  const of = (links, g = group()) => blockedLinkOf({ links, group: g });

  it('one strong step is linked, a possible link or two steps is near, three steps is nothing', () => {
    expect(of([link('strong', true)])).toBe('linked_to_blocked');
    expect(of([link('possible', true)])).toBe('near_blocked');
    expect(of([link('strong', false), link('possible', false)])).toBe(null);
    expect(of([], group({ nearestBlocked: 1 }))).toBe('linked_to_blocked');
    expect(of([], group({ nearestBlocked: 2 }))).toBe('near_blocked');
    expect(of([], group({ nearestBlocked: 3 }))).toBe(null);
    expect(of([link('possible', true), link('strong', true)], group({ nearestBlocked: 2 }))).toBe('linked_to_blocked');
  });

  it('an unavailable group never reads as "no"', () => {
    const none = group({ status: 'unavailable' });
    expect(of([], none)).toBe('unavailable');
    expect(blockedLinkOf({ links: [] })).toBe('unavailable');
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
    const few = (kind, v) => owners(kind, v) <= (WEAK.includes(kind) ? 5 : 10);
    const links = [];
    for (const s of mates) {
      if (s.id === me.id) continue;
      const kinds = ALL.filter(kind => me.prints.some(p => p.kind === kind && has(s, kind, p.fingerprint) && few(kind, p.fingerprint)));
      const n = (list) => kinds.filter(k => list.includes(k)).length;
      const strength = n(STRONG) >= 1 || n(MEDIUM) === 2 ? 'strong' : n(MEDIUM) === 1 || n(WEAK) >= 2 ? 'possible' : null;
      if (strength) links.push(`${s.id}/${strength}/${[...kinds].sort()}/${s.blocked}`);
    }
    const crowds = me.prints.filter(p => !few(p.kind, p.fingerprint)).map(p => `${p.kind}/${owners(p.kind, p.fingerprint)}`);
    return { links: links.sort(), crowds: crowds.sort() };
  }

  it('agrees with the slow version, whatever the order of the input', () => {
    const rng = createRng('seller-links-rules-7');
    const seen = { strong: 0, possible: 0, weakCrowds: 0, otherCrowds: 0 };
    for (let w = 0; w < 800; w++) {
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
        counts: rng.shuffle(me.prints).map(p => ({ ...p, count: world.filter(s => s.simulated === me.simulated && s.prints.some(q => q.fingerprint === p.fingerprint)).length })),
      });
      const result = linksOf(input());
      expect({
        links: result.links.map(l => `${l.sellerId}/${l.strength}/${[...l.kinds].sort()}/${l.blocked}`).sort(),
        crowds: result.crowds.map(c => `${c.kind}/${c.count}`).sort(),
      }).toEqual(slow(world, me));
      expect(linksOf(input())).toEqual(result);
      for (const l of result.links) { expect(Object.values(HARMLESS_REASONS)).toContain(l.reason); seen[l.strength]++; }
      for (const c of result.crowds) seen[WEAK.includes(c.kind) ? 'weakCrowds' : 'otherCrowds']++;
    }
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(50);
  });
});
