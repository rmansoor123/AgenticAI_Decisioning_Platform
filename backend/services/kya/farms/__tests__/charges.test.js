// plan K3 Task 5, ruling S29: what an operator did is charged once, however its farms split, merge, grow or pause. Counted are the
// events, not the score: the reputation has a daily cap that would hide a second one.
import { describe, it, expect } from 'vitest';
import { farmWorld, testingRows, householdRows, rowOf, principal, OPERATOR, NOW, HASHER } from './farm-world.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LONG = 120000;
const charges = (w) => [w.riskEvents().length, w.reputationEvents().length];
const err = () => Object.assign(new Error('SECRET'), { code: 'ECONNREFUSED' });
/** n people on one device, a declined card each. */
const group = (tag, at, n, from) => Array.from({ length: n }, (_, i) => ({ ...rowOf(`${tag}-${at}-${i}`, { principal: `${tag}-p${i}`, instrument: `${tag}-i${at}-${i}`, device: `${tag}-device`, range: `${tag}-range`, cents: 150 }, { ms: from + i * 1000 }), declined: true }));
/** An ordinary checkout of the first person of `x` on the device of `y`. */
const linkOf = (key, x, y, ms) => ({ ...rowOf(key, { principal: `${x}-p0`, device: `${y}-device` }, { ms }), declined: false });
const recommendations = async (w) => { await w.reputation.tick(); return w.rows('kya_actions').length; };

describe('a farm that falls apart', () => {
  it.each([[2, 90], [2, 250], [3, 60], [3, 150], [4, 150]])('into %i parts of %i people when the linking rows leave the window: one charge', async (parts, people) => {
    const w = await farmWorld(); const tags = ['a', 'b', 'c', 'd'].slice(0, parts);
    await w.store([...tags.slice(1).map(t => linkOf(`link-${t}`, 'a', t, NOW - 7 * DAY + 10 * MIN)), ...tags.flatMap(t => group(t, 0, people, NOW - 40 * MIN))]); await w.farms.tick();
    expect(w.campaigns()).toHaveLength(1); expect(w.campaigns()[0]).toMatchObject({ evidence: { memberCount: parts * people }, membersCut: false }); expect(w.campaigns()[0].members).toHaveLength(parts * people);
    w.advance(11 * MIN); await w.farms.tick();
    expect(w.campaigns().filter(c => c.status === 'ACTIVE')).toHaveLength(parts); expect(charges(w)).toEqual([1, 1]);
    expect(await recommendations(w)).toBe(0);
  }, LONG);
  it.each([60, 150])('three groups of %i, active every day, linked on the first only', async (people) => {
    const w = await farmWorld(); await w.store(['b', 'c'].map(t => linkOf(`link-${t}`, 'a', t, NOW - 30 * MIN)));
    for (let d = 0; d <= 8; d++) { await w.store(['a', 'b', 'c'].flatMap(g => group(g, d, people, w.clock() - 20 * MIN))); await w.farms.tick(); expect(charges(w), `day ${d}`).toEqual([1, 1]); w.advance(DAY - HOUR); }
    expect(w.campaigns().filter(c => c.originId !== null)).toHaveLength(2);
  }, LONG);
  it('a big one that comes back weeks later with a third of its people on another device', async () => {
    const w = await farmWorld(); await w.store(group('a', 0, 450, NOW - 40 * MIN)); await w.farms.tick(); w.advance(30 * HOUR); await w.farms.tick(); w.advance(20 * DAY);
    await w.store(group('r', 0, 150, w.clock() - 40 * MIN).map((r, i) => ({ ...r, principalKey: principal(`a-p${i}`) }))); await w.farms.tick();
    expect(charges(w)).toEqual([1, 1]);
  }, LONG);
  it('a list that had to be cut is remembered as cut when the farm gets smaller', async () => {
    const w = await farmWorld(); const { farmConfigOf } = await import('../../../../agents/core/agent-identity/farm-detect.js'); w.farms.config = farmConfigOf({ ...w.farms.config, maxMembers: 8 }, w.farms.config.behaviour);
    await w.store([linkOf('link', 'a', 'b', NOW - 7 * DAY + 10 * MIN), ...group('a', 0, 6, NOW - 40 * MIN), ...group('b', 0, 6, NOW - 40 * MIN)]); await w.farms.tick(); expect(w.campaigns()[0]).toMatchObject({ membersCut: true });
    const insert = w.db.insert; w.db.insert = async (t, ...a) => { if (t === 'kya_campaigns') throw err(); return insert(t, ...a); }; w.advance(11 * MIN); await w.farms.tick(); w.db.insert = insert; expect(w.campaigns()).toMatchObject([{ evidence: { memberCount: 6 }, membersCut: true }]);
    await w.farms.tick(); await w.farms.tick(); expect(w.campaigns().filter(c => c.status === 'ACTIVE')).toHaveLength(2); expect(charges(w)).toEqual([1, 1]);
  });
});

describe('a farm that grows, merges or pauses', () => {
  it.each([[23, 10, 1], [25, 8, 1], [25, 9, 1], [25, 10, 1], [120, 10, 1], [170, 10, 2], [170, 8, 1]])('four people, quiet for %i h, then %i: %i in all', async (pause, people, expected) => {
    const w = await farmWorld(); await w.store([...group('a', 0, 4, NOW - 40 * MIN), ...group('a', 1, 4, NOW - 30 * MIN), ...householdRows('h')]); await w.farms.tick(); expect(charges(w)).toEqual([1, 1]);
    for (let h = 0; h < pause; h++) { w.advance(HOUR); await w.farms.tick(); }
    await w.store(group('a', 2, people, w.clock() - 20 * MIN)); await w.farms.tick(); await w.farms.tick();
    expect(charges(w)).toEqual([expected, expected]);
  }, LONG);
  it('the job was away for 25 h while it grew', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    for (let h = 1; h <= 25; h++) await w.store(testingRows('a', { at: 100 * h, from: NOW + h * HOUR - 30 * MIN, people: 4 + Math.floor(h / 4) }));
    w.advance(25 * HOUR); await w.farms.tick(); expect(w.campaigns()).toHaveLength(1); expect(charges(w)).toEqual([1, 1]);
  });
  it('more than double after every pause', async () => {
    const w = await farmWorld(); for (let k = 0, n = 6; n <= 190; k++, n = n * 2 + 2) { await w.store(group('a', k, n, w.clock() - 40 * MIN)); await w.farms.tick(); expect(charges(w), String(n)).toEqual([1, 1]); w.advance(25 * HOUR); await w.farms.tick(); }
  }, LONG);
  it('three charged farms, quiet for 26 h, linked by ordinary purchases: no fourth charge', async () => {
    const w = await farmWorld(); await w.store([...['a', 'b', 'c'].flatMap(g => testingRows(g)), ...householdRows('h')]); await w.farms.tick(); expect(charges(w)).toEqual([3, 3]);
    w.advance(26 * HOUR); await w.farms.tick();
    await w.store([...['b', 'c'].map(t => linkOf(`l-${t}`, 'a', t, w.clock())), ...testingRows('a', { at: 100, from: w.clock() - 30 * MIN })]); await w.farms.tick();
    expect(w.campaigns().filter(c => c.status === 'ACTIVE').map(c => c.members.length)).toEqual([12]); expect(charges(w)).toEqual([3, 3]);
  });
  it.each([20, 30])('one of four people is replaced every %i h, on a new device each time', async (pause) => {
    const w = await farmWorld();
    for (let k = 0; k < 40; k++) { await w.store(testingRows('t', { at: k * 100, from: w.clock() - 40 * MIN }).map((r, i) => ({ ...r, principalKey: principal(`t-q${k + (i % 4)}`), deviceKey: HASHER.hash('device', `dv${k}`) }))); await w.farms.tick(); w.advance(pause * HOUR); await w.farms.tick(); }
    expect(charges(w)).toEqual([1, 1]);
  }, LONG);
});

describe('a farm that was found too late, so never charged, and comes back in parts', () => {
  /** Found 30 h after its last checkout; `days` later its eight people come back as two groups of four on devices of their own. */
  const late = async (days) => { const w = await farmWorld(); await w.store(group('a', 0, 8, NOW - 40 * MIN)); w.advance(30 * HOUR); await w.farms.tick(); expect(w.campaigns()).toMatchObject([{ status: 'CLOSED', charged: false }]); expect(charges(w)).toEqual([0, 0]); w.advance(days * DAY); await w.remove(group('a', 0, 8, NOW - 40 * MIN)); return w; };   // in the window they would link the parts
  const part = (w, k, at = 0) => testingRows(`part${k}`, { at, from: w.clock() - 40 * MIN }).map((r, i) => ({ ...r, principalKey: principal(`a-p${k * 4 + (i % 4)}`) }));
  const active = (w) => w.campaigns().filter(c => c.status === 'ACTIVE');
  it.each([3, 20])('%i days later, both in one tick: one charge', async (days) => {
    const w = await late(days); await w.store([...part(w, 0), ...part(w, 1)]); await w.farms.tick(); await w.farms.tick();
    expect(active(w)).toHaveLength(2); expect(charges(w)).toEqual([1, 1]); w.farms.announced.clear(); await w.farms.tick(); expect(charges(w)).toEqual([1, 1]);
  });
  it.each([[3, 5 * MIN], [20, 5 * MIN], [3, 13 * HOUR], [20, 13 * HOUR], [20, 9 * DAY]])('%i days later, the second %i ms after the first (12 h are another day): one charge', async (days, pause) => {
    const w = await late(days); await w.store(part(w, 0)); await w.farms.tick(); expect(charges(w)).toEqual([1, 1]);
    w.advance(pause); await w.store(part(w, 1)); await w.farms.tick(); expect(charges(w)).toEqual([1, 1]);
  });
  it.each([3, 20])('%i days later, and any one write of the tick fails: one charge in the end', async (days) => {
    for (let k = 1; k <= 8; k++) for (const done of [false, true]) {
      const w = await late(days); await w.store([...part(w, 0), ...part(w, 1)]); let n = 0;
      for (const op of ['insert', 'update']) { const real = w.db[op].bind(w.db); w.db[op] = async (...a) => { if (++n !== k) return real(...a); if (done) await real(...a); throw err(); }; }
      await w.farms.tick(); w.farms.announced.clear(); await w.farms.tick(); await w.farms.tick();
      expect(active(w), `write ${k}`).toHaveLength(2); expect(charges(w), `write ${k}`).toEqual([1, 1]);
    }
  });
  it('two such farms: a part of both and a part of one are charged once', async () => {
    const w = await farmWorld(); await w.store([...group('a', 0, 6, NOW - 40 * MIN), ...group('b', 0, 6, NOW - 40 * MIN)]); w.advance(30 * HOUR); await w.farms.tick(); expect(w.campaigns()).toHaveLength(2); w.advance(20 * DAY);
    const from = (tag, names) => testingRows(tag, { from: w.clock() - 40 * MIN }).map((r, i) => ({ ...r, principalKey: principal(names[i % 4]) }));
    await w.store([...from('x', ['a-p0', 'a-p1', 'b-p0', 'b-p1']), ...from('y', ['b-p2', 'b-p3', 'b-p4', 'b-p5'])]); await w.farms.tick(); await w.farms.tick();
    expect(active(w)).toHaveLength(2); expect(charges(w)).toEqual([1, 1]);
  });
});

describe('random histories, with failures and restarts', () => {
  const PAUSES = [5 * MIN, HOUR, 7 * HOUR, 30 * HOUR];
  const TABLES = ['kya_campaigns', 'kya_reputation_events', 'risk_events'];
  const randomOf = (seed) => { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; };
  /** A write fails before or after it is done. `quietly`: without failures. */
  async function shaky(rnd) {
    const w = await farmWorld(); const state = { rate: 0 };
    for (const op of ['insert', 'update']) { const real = w.db[op].bind(w.db); w.db[op] = async (t, ...a) => { const hit = TABLES.includes(t) && rnd() < state.rate; if (hit && rnd() < 0.5) throw err(); const r = await real(t, ...a); if (hit) throw err(); return r; }; }
    const quietly = async (rows) => { const { rate } = state; state.rate = 0; await w.store(rows); state.rate = rate; };
    const restart = () => { w.farms.announced.clear(); w.farms.cursors.clear(); w.farms.runCursor = null; };
    return { w, state, quietly, restart };
  }
  it('separate groups: one event each', async () => {
    for (let seed = 1; seed <= 20; seed++) {
      const rnd = randomOf(seed * 7919); const { w, state, quietly, restart } = await shaky(rnd); const started = new Set(); let at = 0;
      for (let step = 0; step < 60; step++) {
        state.rate = rnd() < 0.3 ? 0.4 : 0;
        for (const g of ['g0', 'g1', 'g2', 'g3', 'g4']) if (rnd() < (started.has(g) ? 0.35 : 0.08)) { at += 100; await quietly(testingRows(g, { at, from: w.clock() - 40 * MIN })); started.add(g); }
        if (rnd() < 0.3) restart();
        await w.farms.tick(); w.advance(PAUSES[Math.floor(rnd() * 4)]); if (rnd() < 0.05) w.advance(8 * DAY);
      }
      state.rate = 0; for (const g of started) { at += 100; await quietly(testingRows(g, { at, from: w.clock() - 40 * MIN })); } await w.farms.tick(); await w.farms.tick();
      expect(charges(w), `seed ${seed}`).toEqual([started.size, started.size]);
    }
  }, LONG);
  it('three charged groups that are linked and separated: three events, whatever happens', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const rnd = randomOf(seed * 104729); const { w, state, quietly, restart } = await shaky(rnd); let at = 0;
      await quietly(['a', 'b', 'c'].flatMap(g => testingRows(g))); await w.farms.tick();
      for (let step = 0; step < 50; step++) {
        state.rate = rnd() < 0.3 ? 0.4 : 0;
        for (const g of ['a', 'b', 'c']) if (rnd() < 0.4) { at += 100; await quietly(testingRows(g, { at, from: w.clock() - 40 * MIN })); }
        if (rnd() < 0.25) { const [x, y] = [['a', 'b'], ['b', 'c'], ['a', 'c']][Math.floor(rnd() * 3)]; at++; await quietly([linkOf(`L${at}`, x, y, w.clock() - (rnd() < 0.5 ? 7 * DAY - 10 * MIN : 0))]); }
        if (rnd() < 0.2) restart();
        await w.farms.tick(); w.advance(PAUSES[Math.floor(rnd() * 4)]);
      }
      state.rate = 0; await w.farms.tick(); expect(charges(w), `seed ${seed}`).toEqual([3, 3]);
    }
  }, LONG);
});
