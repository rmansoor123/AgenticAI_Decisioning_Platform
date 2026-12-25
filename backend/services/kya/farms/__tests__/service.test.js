// plan K3 Task 5: the farm job on the real stores and the real rule. What opens, changes and closes a farm, what it costs an operator
// (once), and who the index answers for.
import { describe, it, expect, vi } from 'vitest';
import { farmWorld, testingRows, householdRows, rowOf, principal, OPERATOR, OTHER_OPERATOR, OTHER_RUN, RUN, NOW, HASHER } from './farm-world.js';
import { rawConfig } from '../../../../agents/core/agent-identity/__tests__/behaviour-helpers.js';
import { farmConfigOf } from '../../../../agents/core/agent-identity/farm-detect.js';
import { createFarmRiskEvents } from '../risk-events.js';
import { TICK_EVERY_MS, FIRST_TICK_MS } from '../service.js';
import { gate } from '../../__tests__/helpers/k3-world.js';

const HOUR = 3600e3;
const MIN = 60000;
const err = (code) => Object.assign(new Error('SECRET'), { code });
const askFor = (name, over = {}) => ({ operatorId: OPERATOR, principalKey: principal(name), runId: RUN, ...over });
const failing = (w, op, table, code = 'ECONNREFUSED') => { const real = w.db[op].bind(w.db); w.db[op] = async (t, ...a) => { if (t === table) throw err(code); return real(t, ...a); }; return () => { w.db[op] = real; }; };

describe('opening a farm', () => {
  it('stores it, with its run, and answers for its members', async () => {
    const w = await farmWorld(); await w.store(testingRows('a'));
    await w.farms.tick();
    const [farm, ...more] = w.campaigns();
    expect(more).toEqual([]);
    expect(farm).toMatchObject({ status: 'ACTIVE', operatorId: OPERATOR, families: ['testing'], checkoutCount: 12, closedReason: null, supersededBy: null, keyId: HASHER.keyId, runIds: [RUN], runId: RUN, simulated: true });
    expect(farm.members).toEqual([0, 1, 2, 3].map(i => principal(`a-p${i}`)).sort());
    expect(w.farms.activeFarmOf(askFor('a-p1'))).toEqual({ campaignId: farm.campaignId, status: 'ACTIVE' });
    expect(w.farms.status()).toMatchObject({ ticks: 1, failed: 0, opened: 1, active: 1, found: 1, members: 4 });
  });
  it('a household is counted, and stored nowhere', async () => {
    const w = await farmWorld(); await w.store(householdRows('h'));
    await w.farms.tick();
    expect([w.campaigns(), w.riskEvents(), w.reputationEvents()]).toEqual([[], [], []]);
    expect(w.farms.activeFarmOf(askFor('h-p0'))).toBeNull();
    expect(w.farms.status()).toMatchObject({ structureOnly: 1, members: 0 });
  });
  it('answers for operator, principal and run together: nobody else on the farm\'s device', async () => {
    const w = await farmWorld(); await w.store([...testingRows('a'), rowOf('guest', { principal: 'guest', device: 'a-device' })]);
    await w.farms.tick();
    expect(w.campaigns()).toHaveLength(1);
    expect(w.farms.activeFarmOf(askFor('guest'))).toBeNull();
    for (const over of [{ operatorId: OTHER_OPERATOR }, { runId: null }, { runId: OTHER_RUN }, { principalKey: null }]) expect(w.farms.activeFarmOf(askFor('a-p1', over)), JSON.stringify(over)).toBeNull();
  });
  it('one reputation event and one risk event in ten ticks, also when a tick repeats what a crash cut off', async () => {
    const w = await farmWorld(); await w.store(testingRows('a'));
    const heal = failing(w, 'insert', 'kya_reputation_events');
    await w.farms.tick();
    expect([w.campaigns().length, w.riskEvents().length, w.reputationEvents().length]).toEqual([1, 1, 0]);
    heal();
    for (let i = 0; i < 10; i++) { w.advance(5 * MIN); await w.farms.tick(); w.farms.announced.clear(); }
    expect([w.riskEvents().length, w.reputationEvents().length]).toEqual([1, 1]);
    const [farm] = w.campaigns();
    expect(w.reputationEvents()[0]).toMatchObject({ code: 'rep_farm_active', operatorId: OPERATOR, sourceType: 'campaign', sourceId: farm.campaignId, ts: farm.lastSeenAt, runId: RUN, simulated: true });
    const text = JSON.stringify(w.riskEvents()[0]);
    expect(text).not.toMatch(/k(pr|in|dv|ds|ir|cp)_|KOP-|KAG-|KKY-/);
    expect(w.riskEvents()[0].metadata).toEqual({ campaignId: farm.campaignId, families: ['testing'], memberCount: 4, version: farm.version });
  });
  it('lowers the reputation, and time restores it when the farm is gone', async () => {
    const w = await farmWorld(); await w.store([...testingRows('a'), ...householdRows('h')]);
    await w.farms.tick(); await w.reputation.tick();
    const score = async () => (await w.stores.operators.get(OPERATOR)).reputation.score;
    const low = await score();
    expect(low).toBeLessThan(65);
    await w.remove(testingRows('a').slice(0, 11));
    await w.store(Array.from({ length: 12 }, (_, i) => ({ ...rowOf(`later-${i}`, { principal: `x${i}` }), declined: false })));
    await w.farms.tick();
    expect(w.campaigns()[0]).toMatchObject({ status: 'CLOSED', closedReason: 'evidence_gone' });
    w.advance(60 * 24 * HOUR); await w.reputation.recompute(OPERATOR);
    expect(await score()).toBeCloseTo(100 - (100 - low) / 4, 0);
    expect(w.reputationEvents()).toHaveLength(1);
  });
});

describe('the life of a farm', () => {
  it('an unchanged rerun writes nothing, also when the database gives the keys of an object in another order', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    const flip = (v) => (Array.isArray(v) ? v.map(flip) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, flip(x)])) : v);
    const query = w.db.query.bind(w.db);
    w.db.query = async (t, ...a) => (await query(t, ...a)).map(r => (t === 'kya_campaigns' ? { data: flip(r.data) } : r));
    const before = w.writes();
    for (let i = 0; i < 3; i++) { w.advance(5 * MIN); await w.farms.tick(); }
    expect(w.writes()).toBe(before);
    expect(w.farms.status()).toMatchObject({ opened: 1, updated: 0 });
  });
  it('grows under its id, also when its own rule id would change', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    const [{ campaignId, firstSeenAt }] = w.campaigns();
    // a destination sorts before the device that gave the id, so the core now derives another one
    await w.store(testingRows('a', { people: 5, at: 100, from: NOW - 14 * MIN }).map(r => ({ ...r, destinationKey: HASHER.hash('destination', 'shared') })).slice(0, 6));
    w.advance(5 * MIN); await w.farms.tick();
    expect(w.campaigns()).toHaveLength(1);
    expect(w.campaigns()[0]).toMatchObject({ campaignId, firstSeenAt, status: 'ACTIVE', checkoutCount: 18 });
    expect(w.campaigns()[0].members).toHaveLength(5);
    expect(w.campaigns()[0].infrastructure[0].kind).toBe('destination');
    expect(w.farms.activeFarmOf(askFor('a-p4'))).toMatchObject({ campaignId });
    expect([w.riskEvents().length, w.reputationEvents().length]).toEqual([1, 1]);
  });
  it('without new evidence for 24 h: stale, and it answers no more, even before a tick says so', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    const [{ campaignId }] = w.campaigns();
    w.advance(23 * HOUR); await w.farms.tick();
    expect(w.campaigns()[0].status).toBe('ACTIVE');
    w.advance(HOUR);
    expect(w.farms.activeFarmOf(askFor('a-p0'))).toBeNull();
    await w.farms.tick();
    expect(w.campaigns()[0]).toMatchObject({ campaignId, status: 'CLOSED', closedReason: 'stale' });
    const before = w.writes(); await w.farms.tick();
    expect(w.writes()).toBe(before);
    await w.store(testingRows('a', { at: 200, from: NOW + 23.5 * HOUR })); await w.farms.tick();   // it goes on: the same farm
    expect(w.campaigns()).toMatchObject([{ campaignId, status: 'ACTIVE', closedReason: null }]);
    expect([w.riskEvents().length, w.reputationEvents().length]).toEqual([1, 1]);
  });
  it('evidence that no longer holds closes it; a truncated read closes, shrinks and supersedes nothing', async () => {
    for (const [operatorRows, expected] of [[20000, { status: 'CLOSED', closedReason: 'evidence_gone' }], [1, { status: 'ACTIVE', closedReason: null }]]) {
      const w = await farmWorld(); const rows = testingRows('a'); await w.store(rows); await w.farms.tick();
      await w.remove(rows.slice(0, 10));
      w.farms.operatorRows = operatorRows;
      await w.farms.tick();
      expect(w.campaigns(), operatorRows).toMatchObject([expected]);
      expect(w.farms.activeFarmOf(askFor('a-p0')) !== null).toBe(operatorRows === 1);
      w.advance(30 * HOUR); await w.farms.tick();
      expect(w.campaigns(), operatorRows).toMatchObject([expected]);
      expect(w.farms.status().truncated > 0).toBe(operatorRows === 1);
      expect(w.farms.activeFarmOf(askFor('a-p0'))).toBeNull();
    }
  });
  it('found again on a truncated read it keeps the members that were not read', async () => {
    const w = await farmWorld(); await w.store(testingRows('a', { people: 5 })); await w.farms.tick();
    await w.store(testingRows('a', { people: 4, at: 100, from: NOW - 14 * MIN }));   // the newest 12 rows name four of the five
    w.farms.operatorRows = 12; w.advance(20 * MIN); await w.farms.tick();
    expect(w.farms.status().truncated).toBe(1);
    expect(w.campaigns()).toHaveLength(1);
    expect(w.campaigns()[0].members).toHaveLength(5);
    expect(w.campaigns()[0].evidence.memberCount).toBe(5);
    expect(Date.parse(w.campaigns()[0].lastSeenAt)).toBeGreaterThan(NOW);
  });
  it('rows that the core refuses make the read incomplete for their operator', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick(); await w.remove(testingRows('a').slice(0, 10));
    const bad = { ...rowOf('bad', { principal: 'q' }), deviceKey: 'not a hash' }; await w.db.insert('kya_behaviour', 'behaviour_id', bad.behaviourId, bad);
    await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ status: 'ACTIVE' }]);
    expect(w.farms.status().truncated).toBe(1);
  });
  it('lists at most maxMembers after a truncated read too, counts them all and keeps the others as past ones', async () => {
    const w = await farmWorld(); w.farms.config = farmConfigOf({ ...rawConfig('kya-farm-v2'), maxMembers: 5 }, rawConfig('kya-behaviour-v2'));
    await w.store(testingRows('a', { people: 4 })); await w.farms.tick(); await w.remove(testingRows('a'));
    await w.store(testingRows('a', { people: 6, at: 100, from: NOW - 14 * MIN }));
    w.farms.operatorRows = 11; w.advance(20 * MIN); await w.farms.tick();
    expect(w.campaigns()).toHaveLength(1);
    expect(w.campaigns()[0].members).toHaveLength(5);
    expect(w.campaigns()[0].evidence.memberCount).toBeGreaterThan(5);
    expect(w.campaigns()[0].members.length + w.campaigns()[0].pastMembers.length).toBeGreaterThanOrEqual(w.campaigns()[0].evidence.memberCount);
  });
  it('two farms that turn out to be one: the older goes on, the other is superseded', async () => {
    const w = await farmWorld(); await w.store([...testingRows('a', { from: NOW - 50 * MIN }), ...testingRows('b')]); await w.farms.tick();
    const before = new Map(w.campaigns().map(c => [c.campaignId, c]));
    expect(before.size).toBe(2);
    await w.store([{ ...rowOf('bridge', { principal: 'a-p0', device: 'b-device', range: 'a-range', cents: 150 }), declined: true }]);
    await w.farms.tick();
    const [gone] = w.campaigns().filter(c => c.status === 'CLOSED'); const [left] = w.campaigns().filter(c => c.status === 'ACTIVE');
    expect(gone).toMatchObject({ closedReason: 'superseded', supersededBy: left.campaignId });
    expect(left.members).toHaveLength(8);
    expect([w.riskEvents().length, w.reputationEvents().length]).toEqual([2, 2]);
  });
  it('a closed farm that resumes on other keys is the same one; an active one goes before a closed one', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick(); const [{ campaignId }] = w.campaigns();
    w.advance(30 * HOUR); await w.farms.tick(); expect(w.campaigns()[0].closedReason).toBe('stale');
    const move = (at) => testingRows('a', { at, from: w.clock() - 30 * MIN }).map(r => ({ ...r, destinationKey: HASHER.hash('destination', 'shared') }));
    await w.store(move(300)); await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ campaignId, status: 'ACTIVE' }]);
    const [row] = w.campaigns(); const closed = { ...row, campaignId: 'KFM-PPPPPPPPPPPPPPPP', status: 'CLOSED', closedReason: 'stale', firstSeenAt: new Date(NOW - 48 * HOUR).toISOString() };
    await w.k3.stores.campaigns.put(closed); await w.farms.tick();
    expect(w.campaigns().find(c => c.campaignId === closed.campaignId)).toEqual(closed);
    expect(w.campaigns().find(c => c.campaignId === campaignId).status).toBe('ACTIVE');
  });
  it('another operator on the same device is another farm, and succeeds none', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick(); const [first] = w.campaigns();
    await w.remove(testingRows('a')); await w.store(testingRows('a', { operatorId: OTHER_OPERATOR })); await w.farms.tick();
    expect(w.campaigns()).toHaveLength(2);
    expect(w.campaigns().find(c => c.campaignId === first.campaignId)).toMatchObject({ operatorId: OPERATOR, closedReason: 'evidence_gone', supersededBy: null });
  });
  it('remembers when it was first seen, after those rows are gone', async () => {
    const w = await farmWorld(); const rows = testingRows('a'); await w.store(rows); await w.farms.tick(); const [{ firstSeenAt }] = w.campaigns();
    await w.remove(rows.slice(0, 1)); await w.farms.tick();
    expect(w.campaigns()[0]).toMatchObject({ firstSeenAt, checkoutCount: 11 });
  });
  it('found, old and read incompletely: not closed', async () => {
    const w = await farmWorld({ farms: { operatorRows: 12 } }); await w.store([rowOf('before', { principal: 'z' }), ...testingRows('a')]); await w.farms.tick();
    w.advance(30 * HOUR); await w.farms.tick();
    expect(w.farms.status()).toMatchObject({ found: 1, truncated: 2 });
    expect(w.campaigns()).toMatchObject([{ status: 'ACTIVE' }]);
  });
  it('a farm that a cleanup deletes during the tick does not come back', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    await w.store(testingRows('a', { at: 100, from: NOW - 14 * MIN }).slice(0, 5)); const query = w.db.query.bind(w.db);
    w.db.query = async (t, where, ...a) => { const rows = await query(t, where, ...a); if (t === 'kya_campaigns' && where.includes('operatorId')) w.db.tables.get(t).clear(); return rows; };
    await w.farms.tick();
    expect(w.campaigns()).toEqual([]);
  });
  it('a risk event held back by the hourly cap is written later, once; the reputation does not wait for it', async () => {
    const w = await farmWorld(); await w.store([...testingRows('a'), ...testingRows('b')]);
    w.farms.riskEvents = createFarmRiskEvents({ getDb: w.getDb, clock: w.clock, maxPerHour: 1 });
    await w.farms.tick(); await w.farms.tick();
    expect([w.riskEvents().length, w.reputationEvents().length, w.farms.status().riskEvents]).toEqual([1, 2, 1]);
    w.advance(HOUR); await w.farms.tick(); await w.farms.tick();
    expect([w.riskEvents().length, w.reputationEvents().length]).toEqual([2, 2]);
  });
  it('a new rule version closes no farm by itself: one it does not find stays under its old version until it is stale', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    const [old] = w.campaigns(); const strict = (version) => farmConfigOf({ ...rawConfig('kya-farm-v2'), minPrincipals: 50, version }, rawConfig('kya-behaviour-v2'));
    w.farms.config = strict('kya-farm-v99');
    await w.farms.tick();
    expect(w.campaigns()).toEqual([old]);
    // the farm rule has the same version, the behaviour families another one
    const earlier = { ...old, version: 'kya-farm-v2-kya-behaviour-v99' }; await w.k3.stores.campaigns.put(earlier); w.farms.config = strict('kya-farm-v2');
    await w.farms.tick();
    expect(w.campaigns()).toEqual([earlier]);
    w.advance(25 * HOUR); await w.farms.tick();
    expect(w.campaigns()[0]).toMatchObject({ status: 'CLOSED', closedReason: 'stale', version: earlier.version });
  });
  it('a farm that a new version still finds goes on under that version', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    const [{ campaignId, version }] = w.campaigns();
    w.farms.config = farmConfigOf({ ...rawConfig('kya-farm-v2'), version: 'kya-farm-v99' }, rawConfig('kya-behaviour-v2'));
    await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ campaignId, status: 'ACTIVE' }]);
    expect(w.campaigns()[0].version).not.toBe(version);
    expect(w.riskEvents()).toHaveLength(1);
  });
});

describe('one charge for what the operator did', () => {
  const DAY = 24 * HOUR;
  /** One old checkout that links the two groups, ten minutes before it leaves the window. */
  const link = { ...rowOf('link', { principal: 'a-p0', device: 'b-device' }, { ms: NOW - 7 * DAY + 10 * MIN }), declined: false };
  const charges = (w) => [w.riskEvents().length, w.reputationEvents().length];
  const active = (w) => w.campaigns().filter(c => c.status === 'ACTIVE');
  const scoreOf = async (w) => { await w.reputation.tick(); return (await w.stores.operators.get(OPERATOR)).reputation.score; };
  it('a farm that falls apart because the row that linked it left the window: two farms, one charge, no recommendation', async () => {
    const w = await farmWorld(); await w.store([link, ...testingRows('a'), ...testingRows('b')]); await w.farms.tick();
    const [whole] = w.campaigns(); expect([w.campaigns().length, whole.members.length, whole.originId]).toEqual([1, 8, null]);
    const before = await scoreOf(w);
    w.advance(11 * MIN); await w.farms.tick();
    expect(active(w)).toHaveLength(2);
    expect(active(w).map(c => c.originId).sort()).toEqual([whole.campaignId, null].sort());
    expect(charges(w)).toEqual([1, 1]);
    expect(await scoreOf(w)).toBeCloseTo(before, 1);
    expect(w.rows('kya_actions')).toEqual([]);
    for (const name of ['a-p1', 'b-p1']) expect(w.farms.activeFarmOf(askFor(name)), name).not.toBeNull();
    for (let i = 0; i < 3; i++) { w.farms.announced.clear(); await w.farms.tick(); }
    expect(charges(w)).toEqual([1, 1]);
  });
  it('also when the second part can only be stored by a later tick', async () => {
    const w = await farmWorld(); await w.store([link, ...testingRows('a'), ...testingRows('b')]); await w.farms.tick(); const [whole] = w.campaigns();
    w.advance(11 * MIN); const heal = failing(w, 'insert', 'kya_campaigns'); await w.farms.tick();
    expect(w.campaigns()).toHaveLength(1); expect(w.campaigns()[0].members).toHaveLength(4);
    heal(); await w.farms.tick();
    expect(active(w).map(c => c.originId).sort()).toEqual([whole.campaignId, null].sort());
    expect(charges(w)).toEqual([1, 1]);
  });
  it('two farms that merge and fall apart again: still one charge each', async () => {
    const w = await farmWorld(); await w.store([...testingRows('a'), ...testingRows('b')]); await w.farms.tick();
    await w.store([link]); await w.farms.tick();
    expect(w.campaigns().map(c => c.closedReason).sort()).toEqual([null, 'superseded'].sort());
    const other = w.campaigns().find(c => c.closedReason === 'superseded').members.includes(principal('a-p1')) ? 'a' : 'b';   // the one that was superseded comes back with another core id
    await w.store(testingRows(other, { at: 50, from: NOW - 10 * MIN }).slice(0, 5).map(r => ({ ...r, destinationKey: HASHER.hash('destination', 'shared') })));
    w.advance(11 * MIN); await w.farms.tick();
    expect(active(w)).toHaveLength(2);
    expect(charges(w)).toEqual([2, 2]);
  });
  /** A closed farm of four; later one on new keys, `known` of whose four people were in it. -> the world */
  const later = async (known, days) => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick(); w.advance(30 * HOUR); await w.farms.tick(); expect(w.campaigns()[0].closedReason).toBe('stale');
    w.advance(days * DAY); await w.remove(testingRows('a'));   // while they are in the window the core links them itself
    await w.store(testingRows('n', { from: w.clock() - 40 * MIN }).map((r, i) => (i % 4 < known ? { ...r, principalKey: principal(`a-p${i % 4}`) } : r))); await w.farms.tick();
    return w;
  };
  it('months later: with half of its people from a known farm it comes from that one, with one old principal of four it is new and charged', async () => {
    for (const [known, expected] of [[4, 1], [2, 1], [1, 2], [0, 2]]) {
      const w = await later(known, 60); const [now] = active(w);
      expect([now.originId === null, ...charges(w)], String(known)).toEqual([expected === 2, expected, expected]);
    }
  });
  it('within the week too: one old principal does not make it the farm that just closed', async () => {
    for (const [known, farms] of [[2, 1], [1, 2]]) { const w = await later(known, 4); expect([w.campaigns().length, ...charges(w)], String(known)).toEqual([farms, farms, farms]); }
  });
  it('the same device with other people, later: a farm with an id of its own, charged, and the old one stays as it was', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick(); w.advance(30 * HOUR); await w.farms.tick(); const [old] = w.campaigns();
    w.advance(20 * DAY); const again = testingRows('a', { at: 700, from: w.clock() - 40 * MIN }).map((r, i) => ({ ...r, principalKey: principal(`new-p${i % 4}`) })); await w.store(again); await w.farms.tick(); await w.farms.tick();
    expect(w.campaigns()).toHaveLength(2); expect(w.campaigns().find(c => c.campaignId === old.campaignId)).toEqual(old);
    expect(active(w)[0].campaignId).toMatch(/^KFM-[A-P]{16}$/);
    expect(charges(w)).toEqual([2, 2]);
  });
  it('an open farm without recent evidence (its operator is read incompletely) takes in nobody by one old principal', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick(); w.farms.operatorRows = 12; w.advance(30 * HOUR);
    await w.store(testingRows('n', { from: w.clock() - 40 * MIN }).map((r, i) => (i % 4 ? r : { ...r, principalKey: principal('a-p0') }))); await w.farms.tick();
    expect(w.campaigns()).toHaveLength(2); expect(charges(w)).toEqual([2, 2]);
  });
  it('a part of a part is charged to the first farm; what was last seen more than a year ago is forgotten', async () => {
    const w = await farmWorld(); const put = (c, name, over = {}) => w.k3.stores.campaigns.put({ campaignId: `KFM-${c.repeat(16)}`, status: 'CLOSED', closedReason: 'stale', operatorId: OPERATOR, agentIds: [], members: [principal(`${name}0`), principal(`${name}1`)], infrastructure: [], families: ['testing'], evidence: { memberCount: 1, families: {}, features: {} }, firstSeenAt: new Date(NOW - 30 * DAY).toISOString(), lastSeenAt: new Date(NOW - 30 * DAY).toISOString(), charged: true, runIds: [RUN], runId: RUN, simulated: true, ...over });
    await put('A', 'x'); await put('B', 'a-p', { originId: `KFM-${'A'.repeat(16)}` });
    await put('C', 'b-p', { firstSeenAt: new Date(NOW - 366 * DAY).toISOString(), lastSeenAt: new Date(NOW - 366 * DAY).toISOString() });
    await w.store([...testingRows('a'), ...testingRows('b')]); await w.farms.tick();
    const originFor = (name) => active(w).find(c => c.members.includes(principal(name))).originId;
    expect([originFor('a-p0'), originFor('b-p0')]).toEqual([`KFM-${'A'.repeat(16)}`, null]);
  });
  it('a found farm that continues several charged ones is charged to the oldest; one that was never charged makes nobody free', async () => {
    const at = (days) => new Date(NOW - days * DAY).toISOString();
    const farm = (c, names, first, over = {}) => ({ campaignId: `KFM-${c.repeat(16)}`, status: 'CLOSED', closedReason: 'stale', operatorId: OPERATOR, agentIds: [], members: names.map(principal), infrastructure: [], families: ['testing'], evidence: { memberCount: names.length, families: {}, features: {} }, firstSeenAt: at(first), lastSeenAt: at(20), charged: true, runIds: [RUN], runId: RUN, simulated: true, ...over });
    const A = `KFM-${'A'.repeat(16)}`; const B = `KFM-${'B'.repeat(16)}`;
    for (const [name, stock, origin] of [
      ['one of four from each of two', [farm('A', ['a-p0', 'x', 'y'], 30), farm('B', ['a-p1', 'z', 'q'], 40)], B],
      ['one of four from one', [farm('A', ['a-p0', 'x', 'y'], 30)], null],
      ['three from a farm never charged, one from a charged one', [farm('A', ['a-p0', 'a-p1', 'a-p2'], 40, { charged: false }), farm('B', ['a-p3', 'x', 'y'], 30)], A],
      ['two from each', [farm('A', ['a-p0', 'a-p1'], 40, { charged: false }), farm('B', ['a-p2', 'a-p3'], 30)], B],
      ['two from each, both seen in the window', [farm('A', ['a-p0', 'a-p1'], 40, { charged: false, lastSeenAt: at(3) }), farm('B', ['a-p2', 'a-p3'], 30, { lastSeenAt: at(3), closedReason: 'superseded' })], B],
      ['nobody, on the device of a farm whose member list was cut', [farm('A', ['x', 'y'], 30, { membersCut: true, infrastructure: [{ kind: 'device', key: HASHER.hash('device', 'a-device') }] })], A],
      ['nobody, on the device of any other farm', [farm('A', ['x', 'y'], 30, { infrastructure: [{ kind: 'device', key: HASHER.hash('device', 'a-device') }] })], null],
      ['half of a known farm, seen in the window, in a farm of mostly new people', [farm('A', ['a-p0', 'x'], 30, { lastSeenAt: at(3), closedReason: 'superseded' })], A],
      ['the same, seen before the window', [farm('A', ['a-p0', 'x'], 30, { lastSeenAt: at(8), closedReason: 'superseded' })], null],
      ['less than half of a known farm seen in the window', [farm('A', ['a-p0', 'x', 'y'], 30, { lastSeenAt: at(3), closedReason: 'superseded' })], null],
      ['one former member of a farm whose member list was cut', [farm('A', ['w', 'x', 'y'], 30, { membersCut: true, pastMembers: [principal('a-p0')] })], A],
      ['one from a farm whose member list was cut', [farm('A', ['a-p0', 'x', 'y'], 30, { membersCut: true })], A]
    ]) {
      const w = await farmWorld(); for (const c of stock) await w.k3.stores.campaigns.put(c); await w.store(testingRows('a')); await w.farms.tick(); await w.farms.tick();
      const [now] = active(w); expect(active(w), name).toHaveLength(1);
      expect([now.originId, now.charged], name).toEqual([origin, true]);
      expect(w.reputationEvents().map(e => e.sourceId), name).toEqual([origin ?? now.campaignId]);
      expect(w.riskEvents(), name).toHaveLength(1);
    }
  });
  it('first seen with evidence older than a day: stored as stale and counted, no charge; when it goes on it is charged once', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); w.advance(30 * HOUR); await w.farms.tick(); await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ status: 'CLOSED', closedReason: 'stale' }]);
    expect(charges(w)).toEqual([0, 0]);
    expect(w.farms.status()).toMatchObject({ foundLate: 1, opened: 0, closed: 0 });
    expect(w.campaigns()[0].charged).toBe(false);
    await w.store(testingRows('a', { at: 60, from: w.clock() - 40 * MIN })); await w.farms.tick();
    expect([w.campaigns().length, active(w).length, ...charges(w)]).toEqual([1, 1, 1, 1]);
  });
});

describe('events that are owed', () => {
  const DAY = 24 * HOUR;
  const counts = (w) => [w.riskEvents().length, w.reputationEvents().length];
  const closedUnpaid = async (table) => { const w = await farmWorld(); await w.store(testingRows('a')); const heal = failing(w, 'insert', table); await w.farms.tick(); await w.remove(testingRows('a')); await w.farms.tick(); return { w, heal }; };
  it('a farm that closed before its events could be written gets them, once, up to 7 days after closing', async () => {
    for (const table of ['kya_reputation_events', 'risk_events']) {
      const { w, heal } = await closedUnpaid(table);
      expect(w.campaigns()).toMatchObject([{ status: 'CLOSED', closedReason: 'evidence_gone', owedUntil: new Date(NOW + 7 * DAY).toISOString() }]);
      w.advance(6 * DAY); heal(); w.farms.announced.clear(); await w.farms.tick();
      expect(counts(w), table).toEqual([1, 1]);
      expect(w.reputationEvents()[0].sourceId).toBe(w.campaigns()[0].campaignId);
      expect(w.campaigns()[0]).toMatchObject({ status: 'CLOSED', owedUntil: null });
      const before = w.writes(); w.farms.announced.clear(); await w.farms.tick(); expect(w.writes()).toBe(before);
    }
  });
  it('also one that closes as stale; when they keep failing a tick tries five and leaves the rest to the next', async () => {
    const w = await farmWorld(); const ops = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map(c => `KOP-${c.repeat(16)}`); for (const operatorId of ops) await w.store(testingRows('a', { operatorId }));
    const heal = failing(w, 'insert', 'kya_reputation_events'); await w.farms.tick(); w.advance(25 * HOUR); const before = w.farms.status().failed; await w.farms.tick();
    expect(w.campaigns().every(c => c.closedReason === 'stale' && c.owedUntil !== null)).toBe(true);
    expect(w.farms.status().failed - before).toBe(5);
    heal(); await w.farms.tick(); expect(counts(w)).toEqual([7, 7]);
  });
  it('farms whose events can never be written do not block the others, whichever these are', async () => {
    const ops = 'ABCDEFGH'.split('').map(c => `KOP-${c.repeat(16)}`);
    for (const good of ops) {
      const w = await farmWorld(); for (const operatorId of ops) await w.store(testingRows('a', { operatorId }));
      let bad = () => true; const insert = w.db.insert.bind(w.db); w.db.insert = async (t, pk, id, data) => { if (t === 'kya_reputation_events' && bad(data)) throw err('field_invalid'); return insert(t, pk, id, data); };
      await w.farms.tick(); await w.remove(ops.flatMap(operatorId => testingRows('a', { operatorId }))); await w.farms.tick();
      bad = (data) => data.operatorId !== good; for (let i = 0; i < 2; i++) await w.farms.tick();
      expect(w.reputationEvents().map(e => e.operatorId), good).toEqual([good]);
    }
  });
  it('has a share of the time of its own: a backlog that uses up every tick does not keep it waiting', async () => {
    let now = 0; const w = await farmWorld({ farms: { now: () => now, operatorsAtOnce: 1, liveBudgetMs: 100, budgetMs: 200 } }); const real = w.k3.stores.behaviour.listByOperatorInRun.bind(w.k3.stores.behaviour);
    await w.store(testingRows('a')); const heal = failing(w, 'insert', 'kya_reputation_events'); await w.farms.tick(); await w.remove(testingRows('a')); await w.farms.tick(); heal();
    w.k3.stores.behaviour.listByOperatorInRun = async (...a) => { now += 150; return real(...a); };
    for (const c of 'ABCDEFGHIJ') await w.store([{ ...rowOf('x', { principal: 'z' }, { operatorId: `KOP-${c.repeat(16)}` }), declined: false }]);
    await w.farms.tick(); expect(w.farms.status().operatorsLeft).toBeGreaterThan(0); expect(counts(w)).toEqual([1, 1]);
  });
  it('an open farm that is not found any more, because its operator is read incompletely, gets them too', async () => {
    const w = await farmWorld({ farms: { operatorRows: 30 } }); await w.store(testingRows('a')); const heal = failing(w, 'insert', 'kya_reputation_events'); await w.farms.tick(); heal();
    for (let d = 0; d < 3; d++) { await w.store(Array.from({ length: 40 }, (_, i) => ({ ...rowOf(`y${d}-${i}`, { principal: `y${i}` }, { ms: w.clock() }), declined: false }))); await w.farms.tick(); w.advance(DAY); }
    expect(w.campaigns()).toMatchObject([{ status: 'ACTIVE' }]); expect(counts(w)).toEqual([1, 1]);
  });
  it('not after that, not for a farm that has them, not for one found too late', async () => {
    const { w, heal } = await closedUnpaid('kya_reputation_events'); w.advance(7 * DAY + MIN); heal(); await w.farms.tick(); expect(w.reputationEvents()).toEqual([]);
    const paid = await farmWorld(); await paid.store(testingRows('a')); await paid.farms.tick(); await paid.remove(testingRows('a')); await paid.farms.tick(); expect(paid.campaigns()[0]).toMatchObject({ status: 'CLOSED', owedUntil: null });
    const late = await farmWorld(); await late.store(testingRows('a')); late.advance(30 * HOUR); await late.farms.tick(); expect(late.campaigns()[0]).toMatchObject({ closedReason: 'stale', owedUntil: null }); await late.farms.tick(); expect(counts(late)).toEqual([0, 0]);
  });
  it('a risk event that the hourly cap held back until the farm closed is owed too; only the scope\'s run is looked at', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); w.farms.riskEvents = createFarmRiskEvents({ getDb: w.getDb, clock: w.clock, maxPerHour: 0 }); await w.farms.tick();
    await w.remove(testingRows('a')); await w.farms.tick(); expect(counts(w)).toEqual([0, 1]);
    w.farms.riskEvents = createFarmRiskEvents({ getDb: w.getDb, clock: w.clock });
    w.farms.scopeRunId = OTHER_RUN; await w.farms.tick(); expect(counts(w)).toEqual([0, 1]);
    w.farms.scopeRunId = null; await w.farms.tick(); expect(counts(w)).toEqual([1, 1]);
  });
});

describe('operator by operator (ruling S26)', () => {
  const OPS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map(c => `KOP-${c.repeat(16)}`);
  /** A clock for the budget that a read of rows moves by `ms`. */
  const timed = async (ms, farms = {}) => {
    let now = 0; const w = await farmWorld({ farms: { now: () => now, operatorsAtOnce: 1, liveBudgetMs: 100, budgetMs: 200, ...farms } }); const read = []; const real = w.k3.stores.behaviour.listByOperatorInRun.bind(w.k3.stores.behaviour);
    w.k3.stores.behaviour.listByOperatorInRun = async (operatorId, runId, ...a) => { read.push(`${runId ?? 'live'}:${operatorId[4]}`); now += ms; return real(operatorId, runId, ...a); };
    return { w, tick: async () => { read.length = 0; await w.farms.tick(); return read.map(r => r.replace(RUN, 'run').replace(OTHER_RUN, 'other')).join(' '); } };
  };
  it('one operator with far more rows than the limit keeps nobody else\'s farms from opening and closing', async () => {
    const w = await farmWorld({ farms: { operatorRows: 20 } }); const flood = (at) => Array.from({ length: 200 }, (_, i) => ({ ...rowOf(`f${at}-${i}`, { principal: `f${i}` }), declined: false }));
    const other = testingRows('b', { operatorId: OTHER_OPERATOR }); await w.store([...other, ...flood(0)]); await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ operatorId: OTHER_OPERATOR, status: 'ACTIVE' }]);
    await w.remove(other); await w.store(flood(1)); await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ status: 'CLOSED', closedReason: 'evidence_gone' }]);
    expect(w.farms.status().truncated).toBe(2);
  });
  it('stored farms that cannot be read cost their chunk of operators, not the run', async () => {
    const w = await farmWorld({ farms: { chunk: 2 } }); for (const operatorId of OPS) await w.store(testingRows('a', { operatorId }));
    const query = w.db.query.bind(w.db); w.db.query = async (t, where, params, ...a) => { if (t === 'kya_campaigns' && where.includes('operatorId') && params.includes(OPS[2])) throw err('kya_store_timeout'); return query(t, where, params, ...a); };
    await w.farms.tick();
    expect(w.campaigns().map(c => c.operatorId[4]).sort().join('')).toBe('ABDEFG'); expect(w.farms.status().failed).toBe(1);
  });
  it('a failed read is repeated in halves, down to the operator it fails for; a database that is away is not asked hundreds of times', async () => {
    const w = await farmWorld(); const many = Array.from({ length: 64 }, (_, i) => `KOP-${'ABCDEFGH'[i >> 3]}${'ABCDEFGH'[i & 7]}${'A'.repeat(14)}`); for (const operatorId of many) await w.store(testingRows('a', { operatorId }));
    const query = w.db.query.bind(w.db); let asked = 0; let bad = () => true;
    w.db.query = async (t, where, params, ...a) => { if (t === 'kya_campaigns' && where.includes('operatorId')) { asked++; if (bad(params)) throw err('kya_store_timeout'); } return query(t, where, params, ...a); };
    await w.farms.tick(); expect(w.campaigns()).toEqual([]); expect(asked).toBeLessThanOrEqual(12); expect(w.farms.status().failed).toBeGreaterThan(0);
    asked = 0; bad = (params) => params.includes(many[0]) || params.includes(many[37]); await w.farms.tick();
    expect(w.campaigns()).toHaveLength(62); expect(asked).toBeLessThan(30);
  });
  it('the repeated reads have a time limit', async () => {
    let now = 0; const w = await farmWorld({ farms: { now: () => now } }); for (const operatorId of OPS) await w.store(testingRows('a', { operatorId }));
    const query = w.db.query.bind(w.db); let asked = 0; w.db.query = async (t, where, params, ...a) => { if (t === 'kya_campaigns' && where.includes('operatorId')) { asked++; now += 20000; if (params.length > 1) throw err('kya_store_timeout'); } return query(t, where, params, ...a); };
    await w.farms.tick(); expect(asked).toBe(3);
  });
  it('at most operatorsAtOnce read at the same time, the default a few', async () => {
    const w = await farmWorld(); for (const operatorId of OPS) await w.store(testingRows('a', { operatorId }));
    const real = w.k3.stores.behaviour.listByOperatorInRun.bind(w.k3.stores.behaviour); let open = 0; let most = 0;
    w.k3.stores.behaviour.listByOperatorInRun = async (...a) => { most = Math.max(most, ++open); await new Promise(r => { setTimeout(r, 2); }); open--; return real(...a); };
    await w.farms.tick(); expect(most).toBe(4); expect(w.campaigns()).toHaveLength(7);
  });
  it('when the time is up the next tick goes on with those left out; what they have stays', async () => {
    const { w, tick } = await timed(40); for (const operatorId of OPS) await w.store(testingRows('a', { operatorId, runId: null }));
    expect(await tick()).toBe('live:A live:B live:C'); expect(w.farms.status().operatorsLeft).toBe(4);
    expect(await tick()).toBe('live:D live:E live:F');
    expect(w.campaigns()).toHaveLength(6);
    expect(await tick()).toBe('live:G live:A live:B');
    await w.remove(OPS.flatMap(operatorId => testingRows('a', { operatorId, runId: null })));   // the open farms' operators are still looked at
    expect(await tick()).toBe('live:C live:D live:E');
    expect(w.campaigns().filter(c => c.status === 'CLOSED').map(c => c.operatorId[4]).sort().join('')).toBe('CDE');
    expect(await tick()).toBe('live:F live:G live:A'); expect(await tick()).toBe('live:B');
    expect(w.farms.status()).toMatchObject({ operatorsLeft: 0, active: 0, failed: 0 });
  });
  it('live has its own share of the time, and the runs take turns', async () => {
    const { w, tick } = await timed(40); for (const operatorId of OPS.slice(0, 5)) for (const runId of [null, RUN, OTHER_RUN]) await w.store(testingRows('a', { operatorId, runId }));
    expect(await tick()).toBe('live:A live:B live:C run:A run:B'); expect(await tick()).toBe('live:D live:E live:A other:A other:B');
    expect(await tick()).toBe('live:B live:C live:D run:C run:D'); expect(await tick()).toBe('live:E live:A live:B other:C other:D');
  });
  it('a list of operators that is cut says so and goes on where it stopped', async () => {
    const { w, tick } = await timed(0, { operatorListMax: 3 }); for (const operatorId of OPS) await w.store(householdRows('h', { operatorId, runId: null }));
    expect(await tick()).toBe('live:A live:B live:C'); expect(w.farms.status().operatorListCut).toBe(1);
    expect(await tick()).toBe('live:D live:E live:F');
    expect(await tick()).toBe('live:G live:A live:B live:C'); expect(await tick()).toBe('live:D live:E live:F');
  });
  it('an operator that cannot be read fails alone and holds up nobody: its farms stay', async () => {
    const { w, tick } = await timed(40); for (const operatorId of OPS) await w.store(testingRows('a', { operatorId, runId: null }));
    const query = w.db.query.bind(w.db); w.db.query = async (t, where, params, ...a) => { if (t === 'kya_behaviour' && params[0] === OPS[0]) throw err('ECONNREFUSED'); return query(t, where, params, ...a); };
    expect(await tick()).toBe('live:A live:B live:C'); expect(await tick()).toBe('live:D live:E live:F');
    expect([w.farms.status().failed, w.campaigns().length]).toEqual([1, 5]);
  });
  it('links to another operator are not forgotten in a tick that did not see that one', async () => {
    const { w, tick } = await timed(0); await w.store([...testingRows('a', { runId: null }), { ...rowOf('else', { principal: 'q', device: 'a-device' }, { operatorId: OTHER_OPERATOR, runId: null }), declined: false }]); await tick();
    const own = () => w.campaigns()[0].crossOperatorLinks; expect(own()).toBe(1);
    w.farms.liveBudgetMs = 1; const real = w.k3.stores.behaviour.listByOperatorInRun; let n = 0; w.farms.now = () => (n > 0 ? 50 : 0); w.k3.stores.behaviour.listByOperatorInRun = async (...a) => { n++; return real(...a); };
    await tick(); expect(own()).toBe(1);
  });
  it('the graph gets a bounded number of rows', async () => {
    const graph = { ensureSchema: async () => {}, upsert: vi.fn(async () => {}) }; const w = await farmWorld({ farms: { graph, graphRowsMax: 30 } }); for (const operatorId of OPS.slice(0, 4)) await w.store(testingRows('a', { operatorId })); await w.farms.tick();
    expect(graph.upsert.mock.calls.reduce((n, [r]) => n + r.length, 0)).toBe(24);
    expect(w.farms.status().graphTruncated).toBe(1);
  });
});

describe('the event loop (ruling S25)', () => {
  it('no stretch without a turn handles more than 5,000 rows; an operator gives its newest ones', async () => {
    const touched = new Set(); let most = 0; let running = true;
    const loop = () => { most = Math.max(most, touched.size); touched.clear(); if (running) setImmediate(loop); };
    const graph = { ensureSchema: async () => {}, upsert: vi.fn(async (rows) => { for (const r of rows) touched.add(r); }) };
    const w = await farmWorld({ farms: { graph } }); const turn = () => new Promise(r => { setImmediate(r); });
    const sizes = [[OPERATOR, 7000], [OTHER_OPERATOR, 3000], ['KOP-CCCCCCCCCCCCCCCC', 2500]];
    const rows = sizes.flatMap(([operatorId, n]) => Array.from({ length: n }, (_, i) => rowOf(`${i}`, { principal: `p${i}` }, { operatorId, runId: null, ms: NOW - i * 1000 })))
      .map((r) => { const { principalKey } = r; const o = { ...r }; Object.defineProperty(o, 'principalKey', { enumerable: true, get() { touched.add(o); return principalKey; } }); return o; });
    w.k3.stores.behaviour.operatorIdsSince = async (runId) => ({ ids: runId === null ? sizes.map(([id]) => id) : [], next: null });
    w.k3.stores.behaviour.runIdsSince = async () => [];
    w.k3.stores.behaviour.listByOperatorInRun = async (operatorId, runId, since, limit) => { const own = byOperator.get(operatorId); return { rows: own.slice(0, limit), truncated: own.length > limit }; };
    const byOperator = new Map(sizes.map(([id]) => [id, rows.filter(r => r.operatorId === id)]));
    let asked = 0; w.db.query = async (t, _where, params) => { if (t === 'pay_checkouts') asked += params.length; return []; };
    setImmediate(loop); await w.farms.tick(); running = false; await turn();
    expect(most).toBeGreaterThan(2000);
    expect(most).toBeLessThanOrEqual(5000);
    expect(asked).toBe(5000 + 3000 + 2500);
    expect(w.farms.status()).toMatchObject({ failed: 0, truncated: 1 });
  });
  it('an operator that is cut off keeps its farms; another one\'s are closed', async () => {
    const w = await farmWorld({ farms: { operatorRows: 20 } }); const other = { operatorId: OTHER_OPERATOR };
    await w.store([...testingRows('a'), ...testingRows('b', other)]); await w.farms.tick(); expect(w.campaigns()).toHaveLength(2);
    await w.remove([...testingRows('a').slice(0, 10), ...testingRows('b', other).slice(0, 10)]);
    await w.store(Array.from({ length: 21 }, (_, i) => ({ ...rowOf(`more-${i}`, { principal: `m${i}` }), declined: false })));
    await w.farms.tick();
    expect(Object.fromEntries(w.campaigns().map(c => [c.operatorId, c.status]))).toEqual({ [OPERATOR]: 'ACTIVE', [OTHER_OPERATOR]: 'CLOSED' });
    expect(w.farms.status().truncated).toBe(1);
  });
  it('detection per operator still sees what another operator shares', async () => {
    const w = await farmWorld(); await w.store([...testingRows('a'), { ...rowOf('else', { principal: 'q', device: 'a-device' }, { operatorId: OTHER_OPERATOR }), declined: false }]); await w.farms.tick();
    expect(w.campaigns()[0].crossOperatorLinks).toBe(1);
  });
});

describe('live first', () => {
  it('live farms answer before the runs are even known; without the list of runs those with open farms go on', async () => {
    const w = await farmWorld(); await w.store([...testingRows('a', { runId: null }), ...testingRows('b')]); const g = gate();
    const real = w.k3.stores.behaviour.runIdsSince.bind(w.k3.stores.behaviour); w.k3.stores.behaviour.runIdsSince = async (...a) => { await g.promise; return real(...a); };
    const tick = w.farms.tick(); await vi.waitFor(() => expect(w.farms.activeFarmOf(askFor('a-p0', { runId: null }))).not.toBeNull());
    expect(w.farms.activeFarmOf(askFor('b-p0'))).toBeNull();
    g.open(); await tick; expect(w.farms.activeFarmOf(askFor('b-p0'))).not.toBeNull();
    w.k3.stores.behaviour.runIdsSince = async () => { throw err('ECONNREFUSED'); };
    await w.remove([...testingRows('a', { runId: null }), ...testingRows('b')]); await w.farms.tick();
    expect(w.campaigns().map(c => c.closedReason)).toEqual(['evidence_gone', 'evidence_gone']);
    expect(w.farms.status().lastFailureCode).toBe('ECONNREFUSED');
  });
  it('a Neo4j that takes its time holds up neither the index nor the next decision; one write at a time', async () => {
    const g = gate(); const graph = { ensureSchema: async () => {}, upsert: vi.fn(() => g.promise) }; const w = await farmWorld({ farms: { graph } });
    await w.store(testingRows('a')); await w.farms.decide();
    expect(w.farms.activeFarmOf(askFor('a-p0'))).not.toBeNull();
    await vi.waitFor(() => expect(graph.upsert).toHaveBeenCalledTimes(1));
    await w.store(testingRows('b')); await w.farms.decide();
    expect(w.farms.activeFarmOf(askFor('b-p0'))).not.toBeNull();
    expect(graph.upsert).toHaveBeenCalledTimes(1);
    expect(w.farms.status()).toMatchObject({ ticks: 2, graphSkipped: 1 });
    g.open(); await w.farms.graphing;
  });
  it('an open farm without recent evidence does not hide a fresh one with the same member', async () => {
    for (const order of [[0, 30], [30, 0]]) {
      const w = await farmWorld(); let n = 0;
      for (const hoursOld of order) await w.k3.stores.campaigns.put({ campaignId: `KFM-${'AB'[n++].repeat(16)}`, status: 'ACTIVE', operatorId: OPERATOR, members: [principal('m')], lastSeenAt: new Date(NOW - hoursOld * HOUR).toISOString(), runIds: [RUN], runId: RUN, simulated: true });
      await w.farms.refreshIndex();
      expect(w.farms.activeFarmOf(askFor('m')), String(order)).not.toBeNull();
    }
  });
  it('the stored farms of many operators are read in chunks, one query after the other', async () => {
    const w = await farmWorld({ farms: { chunk: 2 } }); const ops = ['A', 'B', 'C', 'D', 'E'].map(c => `KOP-${c.repeat(16)}`);
    for (const operatorId of ops) await w.store(testingRows('a', { operatorId }));
    const query = w.db.query.bind(w.db); let open = 0; let most = 0; const sizes = [];
    w.db.query = async (t, where, params, ...a) => { if (t !== 'kya_campaigns' || !where.includes('operatorId')) return query(t, where, params, ...a); sizes.push(params.length); most = Math.max(most, ++open); await new Promise(r => { setImmediate(r); }); open--; return query(t, where, params, ...a); };
    await w.farms.tick();
    expect([sizes, most, w.campaigns().length]).toEqual([[2, 2, 1], 1, 5]);
  });
});

describe('each run is a world of its own', () => {
  it('an operator busy in a run does not push its live rows out of the read, and each farm belongs to one run', async () => {
    const w = await farmWorld({ farms: { operatorRows: 15 } });
    await w.store(testingRows('a', { runId: null })); await w.store(testingRows('b')); await w.store(householdRows('h'));
    await w.farms.tick();
    expect(w.farms.status()).toMatchObject({ truncated: 1, failed: 0 });
    expect(w.campaigns().find(c => c.runId === null)).toMatchObject({ operatorId: OPERATOR, runIds: [], simulated: false });
    expect(w.farms.activeFarmOf(askFor('a-p0', { runId: null }))).not.toBeNull();
  });
  it('scopeRunId reads, writes and answers for that run only', async () => {
    const w = await farmWorld(); await w.store([...testingRows('a'), ...testingRows('b', { operatorId: OTHER_OPERATOR, runId: OTHER_RUN }), ...testingRows('c', { runId: null })]);
    await w.farms.tick(); expect(w.campaigns()).toHaveLength(3);
    const others = () => w.campaigns().filter(c => c.runId !== RUN); const before = others();
    w.farms.scopeRunId = RUN; w.advance(30 * HOUR); await w.store(testingRows('d', { from: NOW + 29 * HOUR }));
    await w.farms.tick();
    expect(others()).toEqual(before);
    expect(w.campaigns().filter(c => c.runId === RUN).map(c => c.status).sort()).toEqual(['ACTIVE', 'CLOSED']);
    expect(w.farms.status().active).toBe(1);
  });
  it('a farm of a run without any row left is closed', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    await w.remove(testingRows('a')); await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ status: 'CLOSED', closedReason: 'evidence_gone' }]);
  });
  it('a failure in one run does not stop the others', async () => {
    const w = await farmWorld(); await w.store([...testingRows('a'), ...testingRows('b', { operatorId: OTHER_OPERATOR, runId: OTHER_RUN })]);
    const query = w.db.query.bind(w.db); w.db.query = async (t, where, params, ...a) => { if (t === 'kya_behaviour' && params.includes(RUN)) throw err('ECONNREFUSED'); return query(t, where, params, ...a); };
    await w.farms.tick();
    expect(w.campaigns().map(c => c.runId)).toEqual([OTHER_RUN]);
    expect(w.farms.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNREFUSED' });
    expect(w.logs.filter(l => l.includes('farm'))).toEqual(['[kya] farm detection failed: code=ECONNREFUSED']);
  });
});

describe('what the job reads of Payments', () => {
  it('its answers in chunks, only for a checkout made from that request; without them nothing is decided', async () => {
    const w = await farmWorld({ farms: { chunk: 5 } }); await w.store(testingRows('a'));
    await w.farms.tick();
    const reads = w.db.calls.filter(c => c.table === 'pay_checkouts' && c.op === 'query');
    expect(reads.map(c => c.params.length)).toEqual([5, 5, 2]);
    expect(w.db.calls.filter(c => c.table.startsWith('pay_') && c.op !== 'query' && c.op !== 'insert')).toEqual([]);
    const heal = failing(w, 'query', 'pay_checkouts');
    await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ status: 'ACTIVE' }]);   // no answer is not "nothing was declined"
    heal();
    const pay = [...w.db.tables.get('pay_checkouts').values()]; const refs = pay.map(r => r.data.agentRequestRef);
    pay.forEach((r, i) => { r.data.agentRequestRef = refs[(i + 1) % refs.length]; });   // each names another's request
    await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ status: 'CLOSED', closedReason: 'evidence_gone' }]);
  });
});

describe('the graph', () => {
  const graphOf = (over = {}) => ({ ensureSchema: vi.fn(async () => {}), upsert: vi.fn(async () => {}), ...over });
  it('gets the rows after the decision, and the schema once', async () => {
    const graph = graphOf(); const w = await farmWorld({ farms: { graph } }); await w.store([...testingRows('a'), rowOf('nobody')]);
    await w.farms.tick(); await w.farms.tick();
    expect(graph.ensureSchema).toHaveBeenCalledTimes(1);
    const [rows, options] = graph.upsert.mock.calls.find(([r]) => r.length);
    expect(rows).toHaveLength(12);   // the row without a principal links nothing
    expect(options).toEqual({ batch: 500 });
    expect(w.farms.status()).toMatchObject({ graphEnabled: true, graphReason: null, graphAvailable: true, graphFailed: 0 });
  });
  it('down: farms are found, kept and answered for; the status says so; one attempt per tick', async () => {
    const graph = graphOf({ ensureSchema: vi.fn(async () => { throw err('neo4j_timeout'); }) }); const w = await farmWorld({ farms: { graph } });
    await w.store([...testingRows('a'), ...testingRows('b', { operatorId: OTHER_OPERATOR, runId: OTHER_RUN })]);
    await w.farms.tick();
    expect(w.campaigns()).toHaveLength(2);
    expect(w.farms.activeFarmOf(askFor('a-p0'))).not.toBeNull();
    expect(graph.ensureSchema).toHaveBeenCalledTimes(1);
    expect(w.farms.status()).toMatchObject({ failed: 0, graphAvailable: false, graphFailed: 1, graphFailureCode: 'neo4j_timeout' });
    graph.ensureSchema.mockImplementation(async () => {}); await w.farms.tick();
    expect(w.farms.status()).toMatchObject({ graphAvailable: true, graphFailureCode: null });
  });
  it('not configured: the status gives the reason', async () => {
    expect((await farmWorld()).farms.status()).toMatchObject({ graphEnabled: false, graphReason: 'graph_backend_not_neo4j', graphAvailable: false });
  });
});

describe('the index and the timer', () => {
  it('a new process answers from the stored farms before its first tick; Postgres away keeps what is known', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    w.farms.index = new Map();
    w.farms.start();
    await vi.waitFor(() => expect(w.farms.activeFarmOf(askFor('a-p0'))).not.toBeNull());
    expect(w.farms.status().ticks).toBe(1);
    failing(w, 'query', 'kya_campaigns');
    await w.farms.tick();
    expect(w.farms.activeFarmOf(askFor('a-p0'))).not.toBeNull();
    expect(w.farms.status().failed).toBeGreaterThan(0);
    await w.farms.stop();
  });
  it('first tick after 30 s, then every 5 min; ticks never overlap; none after the stop', async () => {
    const w = await farmWorld(); let ticks = 0; w.farms._tick = async () => { ticks++; };
    vi.useFakeTimers();
    try {
      expect([FIRST_TICK_MS, TICK_EVERY_MS]).toEqual([30000, 300000]);
      w.farms.start(); w.farms.start();
      await vi.advanceTimersByTimeAsync(29999); expect(ticks).toBe(0);
      await vi.advanceTimersByTimeAsync(1); expect(ticks).toBe(1);
      await vi.advanceTimersByTimeAsync(300000); expect(ticks).toBe(2);
      await w.farms.stop(); w.farms.start();
      await vi.advanceTimersByTimeAsync(900000); expect(ticks).toBe(2);
    } finally { vi.useRealTimers(); }
  });
  it('a graph write that does not end holds up no tick', async () => {
    const w = await farmWorld(); let ticks = 0; w.farms._tick = async () => { ticks++; w.farms.graphing = new Promise(() => {}); };
    vi.useFakeTimers();
    try { w.farms.start(); await vi.advanceTimersByTimeAsync(330000); expect(ticks).toBe(2); } finally { vi.useRealTimers(); }
  });
  it('a stop during the reads: the tick ends without a decision', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); const g = gate(); const query = w.db.query.bind(w.db);
    w.db.query = async (t, ...a) => { if (t === 'pay_checkouts') await g.promise; return query(t, ...a); };
    const tick = w.farms.decide(); expect(w.farms.decide()).toBe(tick);
    await new Promise(r => { setTimeout(r, 10); });
    const stop = w.farms.stop(); g.open(); await stop;
    expect([w.campaigns(), w.riskEvents(), w.reputationEvents()]).toEqual([[], [], []]);
  });
});

describe('after a stop', () => {
  it('during the decision: no graph write follows', async () => {
    const graph = { ensureSchema: vi.fn(async () => {}), upsert: vi.fn(async () => {}) }; const w = await farmWorld({ farms: { graph } }); await w.store(testingRows('a'));
    const g = gate(); const list = w.k3.stores.campaigns.listWhereIn.bind(w.k3.stores.campaigns); w.k3.stores.campaigns.listWhereIn = async (...a) => { await g.promise; return list(...a); };
    const tick = w.farms.tick(); await new Promise(r => { setTimeout(r, 20); });
    const stop = w.farms.stop(); g.open(); await Promise.all([tick, stop]);
    expect([graph.ensureSchema.mock.calls.length, graph.upsert.mock.calls.length, w.campaigns()]).toEqual([0, 0, []]);
  });
  it('during the graph\'s schema: no row is written', async () => {
    const g = gate(); const graph = { ensureSchema: vi.fn(() => g.promise), upsert: vi.fn(async () => {}) }; const w = await farmWorld({ farms: { graph } }); await w.store(testingRows('a'));
    await w.farms.decide(); await vi.waitFor(() => expect(graph.ensureSchema).toHaveBeenCalled());
    const stop = w.farms.stop(); g.open(); await stop;
    expect(graph.upsert).not.toHaveBeenCalled();
  });
  it('during a scheduled tick: it is not scheduled again; the stop waits for a graph write', async () => {
    const w = await farmWorld(); const g = gate(); let ticks = 0; w.farms._tick = async () => { ticks++; await g.promise; };
    vi.useFakeTimers();
    try {
      w.farms.start(); await vi.advanceTimersByTimeAsync(30000); expect(ticks).toBe(1);
      const stop = w.farms.stop(); g.open(); await stop;
      await vi.advanceTimersByTimeAsync(900000); expect([ticks, vi.getTimerCount()]).toEqual([1, 0]);
    } finally { vi.useRealTimers(); }
    const h = gate(); const other = await farmWorld(); other.farms.graphing = h.promise; let done = false;
    const stop = other.farms.stop().then(() => { done = true; }); await new Promise(r => { setTimeout(r, 5); });
    expect(done).toBe(false); h.open(); await stop;
  });
});

describe('the observer', () => {
  it('a member\'s next checkout carries the farm as a would-raise; earlier rows and what Payments hears do not change', async () => {
    const w = await farmWorld(); const c = await w.make(); const [first] = [await w.ask(c)];
    const [seen] = w.behaviour(); expect(seen).toMatchObject({ farmId: null });
    await w.k3.stores.campaigns.put({ campaignId: 'KFM-AAAAAAAAAAAAAAAA', status: 'ACTIVE', operatorId: OPERATOR, members: [seen.principalKey], lastSeenAt: new Date(NOW).toISOString(), runIds: [RUN], runId: RUN, simulated: true });
    await w.farms.refreshIndex();
    const calls = w.db.calls.length; expect(w.farms.activeFarmOf(seen)).not.toBeNull(); expect(w.db.calls.length).toBe(calls);   // from memory
    const next = await w.make(); const answer = await w.ask(next);
    expect(Object.keys(answer)).toEqual(Object.keys(first));
    const row = w.behaviour().find(r => r.requestId === next.requestId);
    expect(row).toMatchObject({ farmId: 'KFM-AAAAAAAAAAAAAAAA', decision: { base: 'allow', would: 'stepup', raised: false, mode: 'shadow', reasons: ['kya_farm_would_raise'] } });
    expect(w.behaviour().find(r => r.requestId === c.requestId)).toEqual(seen);
  });
});
