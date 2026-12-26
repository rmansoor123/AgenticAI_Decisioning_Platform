// buyer risk B3a: recording the fingerprints of a buyer and reading the links, over the tables.
import { describe, it, expect, beforeEach } from 'vitest';
import { linksOfBuyer, recordBuyer, deleteBuyer, LIMITS, MAX_LISTED, MAX_UNREAD } from '../index.js';
import { createTestDb } from './helpers/sqlite-db.js';

const KEY = 'ab'.repeat(32), OTHER_KEY = 'cd'.repeat(32);
const DEVICE = 'dev-4f9a7c31b2', DEVICE_2 = 'dev-77aa01e9d4';
const day = (d) => `2026-12-${String(d).padStart(2, '0')}T10:00:00.000Z`;
const hashed = (prefix, c) => `${prefix}_${c.repeat(32)}`;

let t, clock, deps;
beforeEach(() => { t = createTestDb(); clock = Date.parse(day(20)); deps = { db: t.db, now: () => clock, key: KEY, isPostgres: () => true }; });
const record = async (...ids) => { for (const buyerId of ids) await recordBuyer({ buyerId }, deps); };
const read = async (buyerId, source = 'transactions', more = {}) => (await linksOfBuyer({ buyerId }, { ...deps, ...more })).sources.find(s => s.source === source);
/** Two accounts that used a device on two days each. */
function pair(a = 'BYR-A', b = 'BYR-B', deviceFingerprint = DEVICE) { for (const id of [a, b]) for (const d of [1, 5]) t.transaction(id, { deviceFingerprint }, day(d)); }

describe('recording', () => {
  it('stores fingerprints only, no value and no hash of Payments', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE, ipAddress: '81.2.69.142', shippingAddress: '12 Hill Road, Leeds' });
    t.checkout('BYR-A', { cardFingerprint: hashed('cfp', 'a'), deviceKey: hashed('dvk', 'b') });
    const result = await recordBuyer({ buyerId: 'BYR-A' }, deps);
    expect(result).toEqual({ buyerId: 'BYR-A', at: day(20), status: 'recorded', reason: null, sources: [
      { source: 'transactions', status: 'recorded', reason: null, rows: 1, values: 3, unreadable: [], cutOff: false }, { source: 'pay_checkouts', status: 'recorded', reason: null, rows: 1, values: 2, unreadable: [], cutOff: false }] });
    const text = JSON.stringify([t.stored(), result, await linksOfBuyer({ buyerId: 'BYR-A' }, deps)]);
    expect(text).not.toMatch(/dev-4f|81\.2|hill|cfp_|dvk_/i);
    expect(t.stored()).toHaveLength(7);   // five values and one mark of reading for each source
  });
  it('again it changes nothing; what is gone from the tables is gone here', async () => {
    const id = t.transaction('BYR-A', { deviceFingerprint: DEVICE }), first = t.transaction('BYR-A', { deviceFingerprint: DEVICE_2 });
    await record('BYR-A');
    const before = t.stored();
    await record('BYR-A');
    expect(t.stored()).toEqual(before);
    clock += 1000;
    t.remove('transactions', id);
    await record('BYR-A');
    expect(t.stored().filter(r => r.source === 'transactions').map(r => [r.kind, r.row_count])).toEqual([['device', 1], ['read', 1]]);
    expect(first).toBeTruthy();
  });
  it('an older reading that arrives late changes nothing and says so', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE });
    await record('BYR-A');
    const before = t.stored();
    t.transaction('BYR-A', { deviceFingerprint: DEVICE_2 });
    const late = await recordBuyer({ buyerId: 'BYR-A' }, { ...deps, now: () => clock - 5000 });
    expect(late.sources.map(s => s.status)).toEqual(['overtaken', 'overtaken']);
    expect(t.stored()).toEqual(before);
  });
  it('a source that fails is unavailable and its earlier rows stay; the other one is recorded', async () => {
    pair(); await record('BYR-A');
    clock += 1000;
    t.sqlite.exec('DROP TABLE transactions');
    const result = await recordBuyer({ buyerId: 'BYR-A' }, deps);
    expect(result.status).toBe('partial');
    expect(result.sources.map(s => [s.status, s.reason])).toEqual([['unavailable', 'source_failed'], ['recorded', null]]);
    expect(t.stored().filter(r => r.kind === 'device')).toHaveLength(1);
  });
  it('rows of another buyer in the answer mean that the filter failed: nothing is recorded', async () => {
    pair();
    const db = { ...t.db, query: async (table) => t.db.query(table, '1 = 1', [], 100) };
    expect((await recordBuyer({ buyerId: 'BYR-A' }, { ...deps, db })).sources[0]).toMatchObject({ status: 'unavailable', reason: 'source_failed' });
    expect(t.stored().filter(r => r.source === 'transactions')).toEqual([]);
  });
  it('reads the newest rows up to the limit, keeps older values and says that it was cut off', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }, day(1));
    await record('BYR-A');
    for (let i = 0; i <= LIMITS.transactions; i++) t.transaction('BYR-A', { deviceFingerprint: DEVICE_2 }, day(10));
    clock += 1000;
    expect((await recordBuyer({ buyerId: 'BYR-A' }, deps)).sources[0]).toMatchObject({ rows: LIMITS.transactions, cutOff: true });
    expect(t.stored().filter(r => r.kind === 'device')).toHaveLength(2);
    expect((await read('BYR-A')).open).toContain('cut_off');
  });
});

describe('links', () => {
  it('finds the other account with strength, reasons and words, from both sides', async () => {
    pair(); await record('BYR-A', 'BYR-B');
    const seen = await read('BYR-A');
    expect(seen).toMatchObject({ answer: 'links', reason: null, open: [], simulated: false, recordedAt: day(20), linkCount: 1, notCompared: { count: 0, more: false } });
    expect(seen.links[0]).toMatchObject({ buyerId: 'BYR-B', strength: 'possible', kinds: ['device'], rows: { own: 2, other: 2 } });
    expect((await read('BYR-B')).links[0].buyerId).toBe('BYR-A');
  });
  it('compares transactions and Payments never with each other; Payments is marked as simulated', async () => {
    const same = hashed('dvk', 'b');
    t.transaction('BYR-A', { deviceFingerprint: same }); t.checkout('BYR-B', { deviceKey: same }); t.checkout('BYR-C', { deviceKey: same });
    await record('BYR-A', 'BYR-B', 'BYR-C');
    expect((await read('BYR-A')).links).toEqual([]);
    expect(await read('BYR-B', 'pay_checkouts')).toMatchObject({ simulated: true, links: [{ buyerId: 'BYR-C' }] });
  });
  it('a value of more accounts than the limit links nobody and does not read as none', async () => {
    for (let i = 0; i < 11; i++) t.transaction(`BYR-${i}`, { deviceFingerprint: DEVICE });
    await record(...Array.from({ length: 11 }, (_, i) => `BYR-${i}`));
    expect(await read('BYR-0')).toMatchObject({ answer: 'unknown', open: ['crowd'], links: [], shared: [{ kind: 'device', accounts: 11, crowd: true }] });
  });
  it('lists at most the first ones and tells the true number', async () => {
    for (let i = 0; i < 60; i++) for (const id of ['BYR-A', `BYR-${i}`]) t.transaction(id, { deviceFingerprint: `${DEVICE}${i}` }, day(3));
    await record('BYR-A', ...Array.from({ length: 60 }, (_, i) => `BYR-${i}`));
    const seen = await read('BYR-A');
    expect([seen.links.length, seen.linkCount]).toEqual([MAX_LISTED, 60]);
  });
});

describe('"none" is only said when everything was compared', () => {
  const state = async (id = 'BYR-A', more) => { const { answer, open } = await read(id, 'transactions', more); return [answer, open]; };
  it('none: recorded, with a device, and nobody left to read', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); await record('BYR-A');
    expect(await state()).toEqual(['none', []]);
  });
  it('never recorded, others not read, nothing to compare, new rows since', async () => {
    pair();
    expect(await read('BYR-A')).toMatchObject({ answer: 'unknown', reason: 'never_recorded', links: [], linkCount: null, notCompared: null });
    await record('BYR-A');
    expect(await state()).toEqual(['unknown', ['others_not_read']]);
    await record('BYR-B');
    t.transaction('BYR-I', { ipAddress: '81.2.69.142' }); await record('BYR-I');
    expect(await state('BYR-I')).toEqual(['unknown', ['no_card_or_device']]);
    clock += 1000;
    t.transaction('BYR-A', { deviceFingerprint: DEVICE_2 }, new Date(clock).toISOString());
    expect(await state('BYR-A')).toEqual(['links', ['outdated']]);
    expect(await state('BYR-B')).toEqual(['links', ['others_not_read']]);
  });
  it('counts the unread up to a limit; guests are no buyers', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); t.transaction('guest', {}); await record('BYR-A');
    expect((await read('BYR-A')).notCompared).toEqual({ count: 0, more: false });
    for (let i = 0; i <= MAX_UNREAD; i++) t.transaction(`BYR-${i}`, {});
    expect((await read('BYR-A')).notCompared).toEqual({ count: MAX_UNREAD, more: true });
  });
  it('another key: nothing recorded under the old one is compared', async () => {
    pair(); await record('BYR-A', 'BYR-B');
    expect(await read('BYR-A', 'transactions', { key: OTHER_KEY })).toMatchObject({ answer: 'unknown', reason: 'recorded_with_another_key' });
    clock += 1000;
    await recordBuyer({ buyerId: 'BYR-A' }, { ...deps, key: OTHER_KEY });
    expect(await state('BYR-A', { key: OTHER_KEY })).toEqual(['unknown', ['others_not_read']]);
  });
  it('off without a key, unavailable without Postgres, without the table, or in time', async () => {
    pair(); await record('BYR-A', 'BYR-B');
    const answers = async (more) => [(await read('BYR-A', 'transactions', more)), (await recordBuyer({ buyerId: 'BYR-A' }, { ...deps, ...more }))].map(r => [r.answer ?? r.status, r.reason]);
    expect(await answers({ key: undefined })).toEqual([['off', 'hash_key_missing'], ['off', 'hash_key_missing']]);
    expect(await answers({ key: 'short' })).toEqual([['off', 'hash_key_invalid'], ['off', 'hash_key_invalid']]);
    expect(await answers({ isPostgres: () => false })).toEqual([['unavailable', 'not_postgres'], ['unavailable', 'not_postgres']]);
    const never = () => new Promise(() => {});
    expect((await read('BYR-A', 'transactions', { db: { raw: never }, timeoutMs: 10 }))).toMatchObject({ answer: 'unavailable', reason: 'timeout', links: [], linkCount: null });
    t.sqlite.exec('DROP TABLE buyer_fingerprints');
    expect(await read('BYR-A')).toMatchObject({ answer: 'unavailable', reason: 'migration_038_missing' });
    expect((await recordBuyer({ buyerId: 'BYR-A' }, deps)).sources[0]).toMatchObject({ status: 'unavailable', reason: 'migration_038_missing' });
  });
  it('the answer about the unread fails: the links stay, "none" is not said', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); await record('BYR-A');
    const db = { ...t.db, raw: async (sql, params) => { if (sql.includes('DISTINCT')) throw new Error(`secret ${DEVICE}`); return t.db.raw(sql, params); } };
    expect(await read('BYR-A', 'transactions', { db })).toMatchObject({ answer: 'unknown', open: ['others_not_known'], notCompared: null });
  });
  it('an answer of the database that does not fit is no answer', async () => {
    pair(); await record('BYR-A', 'BYR-B');
    for (const rows of [null, [{}], [{ key_id: 'x' }]]) expect(await read('BYR-A', 'transactions', { db: { raw: async () => rows } })).toMatchObject({ answer: 'unavailable', reason: 'not_the_query' });
  });
  it('without a buyer id nothing is asked', async () => {
    const seen = await linksOfBuyer({ buyerId: 'guest' }, deps);
    expect(seen.sources.map(s => [s.answer, s.reason])).toEqual([['unknown', 'buyer_not_given'], ['unknown', 'buyer_not_given']]);
    expect(await recordBuyer({}, deps)).toMatchObject({ status: 'refused', reason: 'buyer_not_given', sources: [] });
    expect(t.asked).toEqual([]);
  });
});

describe('planted rows', () => {
  it('one planted row links an honest buyer at most weakly, says that anybody can enter it, and goes when the row goes', async () => {
    for (const d of [1, 5]) { t.transaction('HONEST', { deviceFingerprint: DEVICE }, day(d)); t.transaction('THIEF', { deviceFingerprint: DEVICE_2 }, day(d)); }
    const planted = t.transaction('HONEST', { deviceFingerprint: DEVICE_2 }, day(6));
    await record('HONEST', 'THIEF');
    const [link] = (await read('HONEST')).links;
    expect(link).toMatchObject({ buyerId: 'THIEF', strength: 'weak', rows: { own: 1, other: 2 } });
    expect(link.reasons).toContain('entered_without_login');
    t.remove('transactions', planted); clock += 1000;
    await record('HONEST');
    expect((await read('HONEST')).links).toEqual([]);
  });
});

it('deletes everything of one buyer and nothing of another', async () => {
  pair(); await record('BYR-A', 'BYR-B');
  expect(await deleteBuyer({ buyerId: 'BYR-A' }, deps)).toEqual({ status: 'deleted', reason: null, deleted: 3 });
  expect(new Set(t.stored().map(r => r.buyer_id))).toEqual(new Set(['BYR-B']));
  expect((await read('BYR-B')).links).toEqual([]);
  expect(await deleteBuyer({ buyerId: '' }, deps)).toEqual({ status: 'refused', reason: 'buyer_not_given', deleted: null });
  expect(await deleteBuyer({ buyerId: 'BYR-B' }, { ...deps, isPostgres: () => false })).toEqual({ status: 'unavailable', reason: 'not_postgres', deleted: null });
});
