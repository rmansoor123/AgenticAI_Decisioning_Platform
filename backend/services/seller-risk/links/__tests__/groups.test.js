// seller plan S2 Task 3: groups over strong links. The random worlds are compared with a slow version that takes the distances
// from repeated relaxing over all edges instead of a walk.
import { describe, it, expect } from 'vitest';
import { createRng } from '../../../ato/simulator/rng.js';
import { groupOf, MAX_STEPS, MAX_SELLERS } from '../groups.js';
import { blockedLinkOf, groupPartialOf } from '../rules.js';

const row = (from, sellerId, over = {}) => ({ from, sellerId, strength: 'strong', kinds: ['taxId'], blocked: false, simulated: false, current: true, ...over });
const answerOf = (links, over = {}) => ({ links, missing: 0, partial: false, ...over });
/** neighbours over a list of edges [a, b, over]; keeps what was asked. */
function graph(edges, { blocked = [], order = (l) => l } = {}) {
  const asked = [];
  const neighbours = async (ids) => {
    asked.push([...ids]);
    return answerOf(order(edges.flatMap(([a, b, over]) => [[a, b], [b, a]].filter(([f]) => ids.includes(f)).map(([f, t]) => row(f, t, { blocked: blocked.includes(t), ...over })))));
  };
  return { neighbours, asked };
}
const group = (edges, options) => groupOf({ sellerId: 'S0', simulated: false, neighbours: graph(edges, options).neighbours });
const steps = (g) => Object.fromEntries(g.members.map(m => [m.sellerId, m.step]));
const UNAVAILABLE = { status: 'unavailable', members: [], steps: 0, tooLarge: false, nearestBlocked: null, missing: 0, partial: false };

describe('groupOf', () => {
  it('nobody linked is a finished, empty group', async () => {
    expect(await group([])).toEqual({ status: 'done', members: [], steps: 0, tooLarge: false, nearestBlocked: null, missing: 0, partial: false });
  });

  it('stops after 3 steps and does not ask about the last ones', async () => {
    expect([MAX_STEPS, MAX_SELLERS]).toEqual([3, 200]);
    const g = graph([['S0', 'S1'], ['S1', 'S2'], ['S2', 'S3'], ['S3', 'S4']]);
    const r = await groupOf({ sellerId: 'S0', simulated: false, neighbours: g.neighbours });
    expect(steps(r)).toEqual({ S1: 1, S2: 2, S3: 3 });
    expect(r).toMatchObject({ steps: 3, tooLarge: false });
    expect(g.asked).toEqual([['S0'], ['S1'], ['S2']]);
  });

  it('ends on a cycle, asks about nobody twice and leaves the seller out', async () => {
    const g = graph([['S0', 'S1'], ['S1', 'S2'], ['S2', 'S0'], ['S1', 'S1'], ['S0', 'S0']]);
    const r = await groupOf({ sellerId: 'S0', simulated: false, neighbours: g.neighbours });
    expect(steps(r)).toEqual({ S1: 1, S2: 1 });
    expect(r.steps).toBe(1);
    expect(g.asked).toEqual([['S0'], ['S1', 'S2']]);
  });

  it('does not follow possible links or the other world', async () => {
    const possible = { strength: 'possible', kinds: ['email'] };
    expect((await group([['S0', 'S1', possible], ['S1', 'S2'], ['S0', 'S3', { simulated: true }]])).members).toEqual([]);
  });

  it('says how each member is linked, with harmless reasons', async () => {
    const r = await group([['S0', 'S2', { kinds: ['phone', 'email'] }], ['S0', 'S1'], ['S1', 'S9'], ['S2', 'S9'], ['S0', 'S1', { kinds: ['document'] }]], { blocked: ['S9'] });
    expect(r.members).toEqual([
      { sellerId: 'S1', step: 1, blocked: false, via: { sellerId: 'S0', kinds: ['taxId', 'document'], reasons: ['same_owner'], current: true } },
      { sellerId: 'S2', step: 1, blocked: false, via: { sellerId: 'S0', kinds: ['email', 'phone'], reasons: ['family_accountant_or_agency'], current: true } },
      { sellerId: 'S9', step: 2, blocked: true, via: { sellerId: 'S1', kinds: ['taxId'], reasons: ['same_owner'], current: true } },
    ]);
    expect(r.nearestBlocked).toBe(2);
    expect(blockedLinkOf({ links: [], crowds: [], partial: false, group: r })).toBe('near_blocked');
  });
});

it('blocked in one of two rows for a seller is blocked, in either order', async () => {
  const rows = [row('S0', 'S1', { blocked: true }), row('S0', 'S1')];
  for (const answer of [rows, [...rows].reverse()]) {
    const r = await groupOf({ sellerId: 'S0', simulated: false, neighbours: async (ids) => (ids[0] === 'S0' ? answerOf(answer) : answerOf([])) });
    expect([r.members[0].blocked, r.nearestBlocked]).toEqual([true, 1]);
  }
});

it('says when the link of a member rests on changed details', async () => {
  const old = { current: false };
  const r = await group([['S0', 'S1', old], ['S0', 'S2', old], ['S0', 'S2'], ['S1', 'S3', old], ['S2', 'S3']]);
  expect(r.members.map(m => [m.sellerId, m.via.sellerId, m.via.current])).toEqual([['S1', 'S0', false], ['S2', 'S0', true], ['S3', 'S1', false]]);
});

it('says how many sellers are gone (at least) and that details were read in part, at whatever step', async () => {
  const chain = { S0: 'S1', S1: 'S2', S2: 'S3' };
  const walk = (over) => groupOf({ sellerId: 'S0', simulated: false, neighbours: async ([id]) => answerOf([row(id, chain[id])], over[id]) });
  expect(await walk({ S0: { missing: 2 }, S1: { missing: 3 }, S2: { missing: 1 } })).toMatchObject({ status: 'done', missing: 3, partial: false });
  for (const id of ['S0', 'S1', 'S2']) expect(await walk({ [id]: { partial: true } })).toMatchObject({ status: 'done', steps: 3, partial: true });
  // also when the walk ends there
  expect(await groupOf({ sellerId: 'S0', simulated: false, neighbours: async () => answerOf([], { missing: 1, partial: true }) })).toMatchObject({ members: [], missing: 1, partial: true });
});

it('takes the same row very often in reasonable time', async () => {
  const many = new Array(100000).fill(row('S0', 'S1'));
  const start = performance.now();
  const r = await groupOf({ sellerId: 'S0', simulated: false, neighbours: async (ids) => (ids[0] === 'S0' ? answerOf(many) : answerOf([])) });
  expect(r.members[0].via.kinds).toEqual(['taxId']);
  expect(performance.now() - start).toBeLessThan(1500);
});

describe('too large', () => {
  const star = (n, from = 'S0', name = 'M') => Array.from({ length: n }, (_, i) => [from, `${name}${i}`]);

  it('200 sellers with the seller itself are a group, 201 are too large', async () => {
    const r = await group(star(199));
    expect([r.tooLarge, r.members.length]).toEqual([false, 199]);
    expect(await group(star(200), { blocked: ['M150'] })).toEqual({ status: 'done', members: [], steps: 0, tooLarge: true, nearestBlocked: 1, missing: 0, partial: false });
  });

  it('keeps the whole steps before, and does not ask further', async () => {
    const g = graph([['S0', 'S1'], ...star(300, 'S1')], { blocked: ['M7'] });
    const r = await groupOf({ sellerId: 'S0', simulated: false, neighbours: g.neighbours });
    expect(r).toMatchObject({ status: 'done', steps: 1, tooLarge: true, nearestBlocked: 2 });
    expect(steps(r)).toEqual({ S1: 1 });
    expect(g.asked).toHaveLength(2);
  });
});

describe('an answer that cannot be read is unavailable, never "no links"', () => {
  // a possible link would be passed over without a word
  const possible = (over) => [row('S0', 'S1', { strength: 'possible', kinds: ['email'], ...over })];
  const answers = {
    undefined: undefined, 'a set': new Set(), null: null, 'an object': {}, 'a hole': new Array(1), 'an empty row': [null],
    'from somebody not asked': [row('S7', 'S1')], 'no target': [row('S0', undefined)],
    'unknown strength': [row('S0', 'S1', { strength: 'STRONG' })], 'no strength': [row('S0', 'S1', { strength: undefined })],
    'no kinds': possible({ kinds: [] }), 'kinds as text': possible({ kinds: 'email' }), 'kinds that are no list': possible({ kinds: { 0: 'email', length: 1 } }), 'unknown kind': possible({ kinds: ['email', 'country'] }),
    'strong by a weak kind': [row('S0', 'S1', { kinds: ['ip'] })], 'blocked not known': [row('S0', 'S1', { blocked: undefined })], 'world not known': [row('S0', 'S1', { simulated: undefined })],
    'current not known': [row('S0', 'S1', { current: undefined })],
    'one bad row among good ones': [row('S0', 'S1'), {}],
  };
  for (const [name, answer] of Object.entries(answers)) {
    it(name, async () => { expect(await groupOf({ sellerId: 'S0', simulated: false, neighbours: async (ids) => (ids[0] === 'S0' ? answerOf(answer) : answerOf([])) })).toEqual(UNAVAILABLE); });
  }
  it('also when the answer around the rows is not whole', async () => {
    for (const answer of [undefined, null, [], [row('S0', 'S1')], { links: [] }, answerOf([], { missing: undefined }), answerOf([], { missing: -1 }), answerOf([], { missing: '1' }), answerOf([], { partial: undefined })]) {
      expect(await groupOf({ sellerId: 'S0', simulated: false, neighbours: async () => answer })).toEqual(UNAVAILABLE);
    }
  });
  it('the row that these are made from is good', async () => {
    for (const answer of [[row('S0', 'S1')], possible()]) expect((await groupOf({ sellerId: 'S0', simulated: false, neighbours: async (ids) => (ids[0] === 'S0' ? answerOf(answer) : answerOf([])) })).status).toBe('done');
  });
  it('also when it throws at the first step', async () => {
    expect(await groupOf({ sellerId: 'S0', simulated: false, neighbours: () => { throw new Error('x'); } })).toEqual(UNAVAILABLE);
  });
  it('also without a seller, its world or a function', async () => {
    const neighbours = async () => answerOf([]);
    for (const input of [undefined, { simulated: false, neighbours }, { sellerId: 'S0', neighbours }, { sellerId: 'S0', simulated: false }]) expect(await groupOf(input)).toEqual(UNAVAILABLE);
  });
});

describe('what was found stays when a later step fails', () => {
  const chain = { S0: 'S1', S1: 'S2', S2: 'S3' };
  const failures = {
    'throws': () => { throw new Error('x'); }, 'is cut off': () => { throw Object.assign(new Error('x'), { code: 'cut_off' }); },
    'cannot be read': () => ({ links: 'x' }), 'has a bad row': () => answerOf([row('S1', 'S2', { blocked: undefined })]),
  };
  for (const [name, fail] of Object.entries(failures)) {
    it(`a step that ${name}`, async () => {
      const walk = (failing, blocked) => groupOf({ sellerId: 'S0', simulated: false, neighbours: async ([id]) => (id === failing ? fail() : answerOf([row(id, chain[id], { blocked: chain[id] === blocked })])) });
      const second = await walk('S1', 'S1');
      expect(second).toMatchObject({ status: 'done', steps: 1, nearestBlocked: 1, partial: true });
      expect([steps(second), blockedLinkOf({ links: [], crowds: [], partial: false, group: second }), groupPartialOf(second)]).toEqual([{ S1: 1 }, 'linked_to_blocked', true]);
      const third = await walk('S2', 'S2');
      expect(third).toMatchObject({ status: 'done', steps: 2, nearestBlocked: 2, partial: true });
      expect([steps(third), blockedLinkOf({ links: [], crowds: [], partial: false, group: third }), groupPartialOf(third)]).toEqual([{ S1: 1, S2: 2 }, 'near_blocked', true]);
    });
  }
  it('an answer that was cut off at the first step is a group read in part, without members', async () => {
    const r = await groupOf({ sellerId: 'S0', simulated: false, neighbours: failures['is cut off'] });
    expect(r).toEqual({ ...UNAVAILABLE, status: 'done', partial: true });
  });
});

describe('random worlds', () => {
  /** Slow: distances by relaxing every edge again and again; no queue, no levels. */
  function slow(ids, edges, blocked) {
    const far = Object.fromEntries(ids.map(id => [id, id === 'S0' ? 0 : Infinity]));
    for (let round = 0; round < ids.length; round++) for (const [a, b] of edges) { far[a] = Math.min(far[a], far[b] + 1); far[b] = Math.min(far[b], far[a] + 1); }
    const members = ids.filter(id => far[id] > 0 && far[id] <= 3);
    const near = members.filter(id => blocked.includes(id)).map(id => far[id]);
    return { steps: Object.fromEntries(members.map(id => [id, far[id]])), last: Math.max(0, ...members.map(id => far[id])), nearest: near.length ? Math.min(...near) : null };
  }

  it('agrees with the slow version, whatever the order of the answers', async () => {
    const rng = createRng('seller-links-groups-7');
    const seen = [0, 0, 0, 0];
    for (let w = 0; w < 400; w++) {
      const ids = Array.from({ length: rng.int(1, 14) }, (_, i) => `S${i}`);
      const edges = Array.from({ length: rng.int(0, 16) }, () => [rng.pick(ids), rng.pick(ids), { kinds: [rng.pick(['taxId', 'document', 'bankAccount'])] }]);
      const weak = Array.from({ length: 3 }, () => [rng.pick(ids), rng.pick(ids), { strength: 'possible', kinds: ['phone'] }]);
      const blocked = ids.filter(() => rng.chance(0.15));
      const g = graph([...edges, ...weak], { blocked, order: rng.shuffle });
      const r = await groupOf({ sellerId: 'S0', simulated: false, neighbours: g.neighbours });
      const expected = slow(ids, edges, blocked);
      expect([steps(r), r.steps, r.nearestBlocked, r.tooLarge]).toEqual([expected.steps, expected.last, expected.nearest, false]);
      const flat = g.asked.flat();
      expect(new Set(flat).size).toBe(flat.length);
      for (const m of r.members) expect(edges.some(([a, b]) => [`${a},${b}`, `${b},${a}`].includes(`${m.via.sellerId},${m.sellerId}`)) && (expected.steps[m.via.sellerId] ?? 0) === m.step - 1).toBe(true);
      expect(await group([...rng.shuffle(edges), ...weak], { blocked, order: rng.shuffle })).toEqual(r);
      seen[r.steps]++;
    }
    for (const n of seen) expect(n).toBeGreaterThan(20);
  });
});
