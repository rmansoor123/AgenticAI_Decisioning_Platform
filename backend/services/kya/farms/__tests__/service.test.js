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
    for (const [readLimit, expected] of [[20000, { status: 'CLOSED', closedReason: 'evidence_gone' }], [1, { status: 'ACTIVE', closedReason: null }]]) {
      const w = await farmWorld(); const rows = testingRows('a'); await w.store(rows); await w.farms.tick();
      await w.remove(rows.slice(0, 10));
      w.farms.readLimit = readLimit;
      await w.farms.tick();
      expect(w.campaigns(), readLimit).toMatchObject([expected]);
      expect(w.farms.activeFarmOf(askFor('a-p0')) !== null).toBe(readLimit === 1);
      w.advance(30 * HOUR); await w.farms.tick();
      expect(w.campaigns(), readLimit).toMatchObject([expected]);
      expect(w.farms.status().truncated > 0).toBe(readLimit === 1);
      expect(w.farms.activeFarmOf(askFor('a-p0'))).toBeNull();
    }
  });
  it('found again on a truncated read it keeps the members that were not read', async () => {
    const w = await farmWorld(); await w.store(testingRows('a', { people: 5 })); await w.farms.tick();
    await w.store(testingRows('a', { people: 4, at: 100, from: NOW - 14 * MIN }));   // the newest 12 rows name four of the five
    w.farms.readLimit = 12; w.advance(20 * MIN); await w.farms.tick();
    expect(w.farms.status().truncated).toBe(1);
    expect(w.campaigns()).toHaveLength(1);
    expect(w.campaigns()[0].members).toHaveLength(5);
    expect(w.campaigns()[0].evidence.memberCount).toBe(5);
    expect(Date.parse(w.campaigns()[0].lastSeenAt)).toBeGreaterThan(NOW);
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
    const w = await farmWorld({ farms: { readLimit: 12 } }); await w.store([rowOf('before', { principal: 'z' }), ...testingRows('a')]); await w.farms.tick();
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
    const [old] = w.campaigns(); const strict = (version) => farmConfigOf({ ...rawConfig('kya-farm-v1'), minPrincipals: 50, version }, rawConfig('kya-behaviour-v1'));
    w.farms.config = strict('kya-farm-v99');
    await w.farms.tick();
    expect(w.campaigns()).toEqual([old]);
    // the farm rule has the same version, the behaviour families another one
    const earlier = { ...old, version: 'kya-farm-v1-kya-behaviour-v99' }; await w.k3.stores.campaigns.put(earlier); w.farms.config = strict('kya-farm-v1');
    await w.farms.tick();
    expect(w.campaigns()).toEqual([earlier]);
    w.advance(25 * HOUR); await w.farms.tick();
    expect(w.campaigns()[0]).toMatchObject({ status: 'CLOSED', closedReason: 'stale', version: earlier.version });
  });
  it('a farm that a new version still finds goes on under that version', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); await w.farms.tick();
    const [{ campaignId, version }] = w.campaigns();
    w.farms.config = farmConfigOf({ ...rawConfig('kya-farm-v1'), version: 'kya-farm-v99' }, rawConfig('kya-behaviour-v1'));
    await w.farms.tick();
    expect(w.campaigns()).toMatchObject([{ campaignId, status: 'ACTIVE' }]);
    expect(w.campaigns()[0].version).not.toBe(version);
    expect(w.riskEvents()).toHaveLength(1);
  });
});

describe('each run is a world of its own', () => {
  it('a big run does not push live rows out of the read, and each farm belongs to one run', async () => {
    const w = await farmWorld({ farms: { readLimit: 15 } });
    await w.store(testingRows('a', { runId: null })); await w.store(testingRows('b', { operatorId: OTHER_OPERATOR })); await w.store(householdRows('h', { operatorId: OTHER_OPERATOR }));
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
  it('a stop during the reads: the tick ends without a decision', async () => {
    const w = await farmWorld(); await w.store(testingRows('a')); const g = gate(); const query = w.db.query.bind(w.db);
    w.db.query = async (t, ...a) => { if (t === 'pay_checkouts') await g.promise; return query(t, ...a); };
    const tick = w.farms.tick(); expect(w.farms.tick()).toBe(tick);
    await new Promise(r => { setTimeout(r, 10); });
    const stop = w.farms.stop(); g.open(); await stop;
    expect([w.campaigns(), w.riskEvents(), w.reputationEvents()]).toEqual([[], [], []]);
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
