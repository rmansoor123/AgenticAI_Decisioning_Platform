// buyer risk B3a: recording the fingerprints of a buyer and reading the links, over the tables.
import { describe, it, expect, beforeEach } from 'vitest';
import { linksOfBuyer, recordBuyer, deleteBuyer, LIMITS, MAX_LISTED, MAX_UNREAD } from '../index.js';
import { codeOf, MAX_OWN } from '../store.js';
import { spellingsOf } from '../kinds.js';
import { createTestDb } from './helpers/sqlite-db.js';

const KEY = 'ab'.repeat(32), OTHER_KEY = 'cd'.repeat(32);
const DEVICE = 'dev-4f9a7c31b2', DEVICE_2 = 'dev-77aa01e9d4';
const day = (d) => `2026-12-${String(d).padStart(2, '0')}T10:00:00.000Z`;
const hashed = (prefix, c) => `${prefix}_${c.repeat(32)}`;

let t, clock, deps;
beforeEach(() => { clock = Date.parse(day(20)); t = createTestDb({ now: () => clock }); deps = { db: t.db, key: KEY, isPostgres: () => true }; });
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
    clock -= 5000;
    const late = await recordBuyer({ buyerId: 'BYR-A' }, deps);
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

describe('a reading that was cut off', () => {
  const fill = (id, n, deviceFingerprint = DEVICE_2) => { for (let i = 0; i < n; i++) t.transaction(id, { deviceFingerprint }, day(10)); };
  it('does not move the first day of a device that it saw again', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE_2 }, day(1)); await record('BYR-A');
    fill('BYR-A', LIMITS.transactions); clock += 1000; await record('BYR-A');
    expect(t.stored().find(r => r.kind === 'device')).toMatchObject({ first_seen_at: day(1), last_seen_at: day(10), cut_off: 1 });
  });
  it('a planted link whose row is gone is kept, but says that its rows were not reached', async () => {
    pair('THIEF', 'FRIEND', DEVICE);
    const planted = [1, 5].map(d => t.transaction('BYR-A', { deviceFingerprint: DEVICE }, day(d)));
    await record('THIEF', 'FRIEND', 'BYR-A');
    planted.forEach(id => t.remove('transactions', id)); fill('BYR-A', LIMITS.transactions + 1); clock += 1000; await record('BYR-A');
    const seen = await read('BYR-A');
    expect(seen.links.map(l => [l.buyerId, l.confirmed])).toEqual([['FRIEND', false], ['THIEF', false]]);
    expect(seen.links[0].text).toMatch(/may be gone/);
    expect((await read('THIEF')).links.map(l => [l.buyerId, l.confirmed])).toEqual([['BYR-A', false], ['FRIEND', true]]);
  });
  it('rows that anybody can add do not take away an existing link, whether the invented devices were used on one day or on many', async () => {
    pair();
    await record('BYR-A', 'BYR-B');
    for (let i = 0; i < 240; i++) for (const d of [9, 11]) t.transaction('BYR-A', { deviceFingerprint: `invented-${i}-x7`, ipAddress: `81.2.${i}.7`, shippingAddress: `${i} Hill Road, Leeds` }, day(d));
    clock += 1000;
    expect((await recordBuyer({ buyerId: 'BYR-A' }, deps)).sources[0]).toMatchObject({ rows: 482, values: 721, cutOff: false });
    for (const id of ['BYR-A', 'BYR-B']) expect((await read(id)).links.map(l => [l.strength, l.confirmed])).toEqual([['possible', true]]);
    // nor when their number goes beyond what one reading sees
    for (let i = 0; i < 100; i++) t.transaction('BYR-A', { deviceFingerprint: `more-${i}-x7` }, day(12));
    clock += 1000; await record('BYR-A');
    for (const id of ['BYR-A', 'BYR-B']) expect((await read(id)).links).toHaveLength(1);
    expect((await read('BYR-A')).links[0].confirmed).toBe(false);
  });
  it('when all rows were read, what is gone goes, however many values there are', async () => {
    const planted = t.transaction('BYR-A', { deviceFingerprint: DEVICE }); t.transaction('THIEF', { deviceFingerprint: DEVICE });
    await record('BYR-A', 'THIEF');
    expect((await read('BYR-A')).linkCount).toBe(1);
    t.remove('transactions', planted);
    for (let i = 0; i < 300; i++) t.transaction('BYR-A', { deviceFingerprint: `invented-${i}-x7` }, day(10));
    clock += 1000; await record('BYR-A');
    expect(await read('BYR-A')).toMatchObject({ links: [], open: [], answer: 'none' });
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
    for (let i = 0; i < 11; i++) for (const d of [1, 5]) t.transaction(`BYR-${i}`, { deviceFingerprint: DEVICE }, day(d));
    await record(...Array.from({ length: 11 }, (_, i) => `BYR-${i}`));
    expect(await read('BYR-0')).toMatchObject({ answer: 'unknown', open: ['crowd'], links: [], shared: [{ kind: 'device', accounts: 11, lasting: 11, crowd: true }] });
    expect((await read('BYR-0')).text).toMatch(/no sign that it is harmless/);
  });
  it('planted single rows neither hide a ring nor blur a family', async () => {
    pair('RING-1', 'RING-2'); pair('RING-3', 'RING-4');
    const planted = Array.from({ length: 8 }, (_, i) => `PLANT-${i}`);
    for (const id of planted) t.transaction(id, { deviceFingerprint: DEVICE }, day(6));
    await record('RING-1', 'RING-2', 'RING-3', 'RING-4', ...planted);
    const seen = await read('RING-1');
    expect(seen.links.map(l => [l.buyerId, l.strength])).toEqual([['RING-2', 'possible'], ['RING-3', 'possible'], ['RING-4', 'possible']]);
    expect(seen.shared).toEqual([{ kind: 'device', accounts: 12, lasting: 4, crowd: false }]);
    expect(seen.open).toEqual(['only_counted']);   // the eight stand in no list, and that is said
  });
  it('many accounts that used a device on one day only are counted, and that does not read as none', async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `BYR-${i}`);
    for (const id of ids) t.transaction(id, { deviceFingerprint: DEVICE });
    await record(...ids);
    expect(await read('BYR-0')).toMatchObject({ answer: 'unknown', open: ['only_counted'], links: [], shared: [{ kind: 'device', accounts: 11, lasting: 0, crowd: false }] });
  });
  it('Payments counts every account towards the crowd', async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `BYR-${i}`);
    for (const id of ids) t.checkout(id, { cardFingerprint: hashed('cfp', 'a') });
    await record(...ids);
    expect(await read('BYR-0', 'pay_checkouts')).toMatchObject({ answer: 'unknown', open: ['crowd'], shared: [{ kind: 'card', accounts: 11, crowd: true }] });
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
  it('exactly the limit of unread buyers is no "more"', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); await record('BYR-A');
    for (let i = 0; i < MAX_UNREAD; i++) t.transaction(`BYR-${i}`, {});
    expect((await read('BYR-A')).notCompared).toEqual({ count: MAX_UNREAD, more: false });
  });
  it('the other buyer was read only in part: rows or invented devices beyond the limit hide the shared one', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); t.transaction('BYR-B', { deviceFingerprint: DEVICE }, day(1));
    for (let i = 0; i <= LIMITS.transactions; i++) t.transaction('BYR-B', { deviceFingerprint: DEVICE_2 }, day(10));
    await record('BYR-A', 'BYR-B');
    expect(await state()).toEqual(['unknown', ['others_cut_off']]);
    expect((await read('BYR-A')).text).toMatch(/other buyers were read only in part/);
    t.sqlite.exec("DELETE FROM transactions WHERE data LIKE '%BYR-B%'"); await deleteBuyer({ buyerId: 'BYR-B' }, deps);
    expect(await state()).toEqual(['none', []]);
    expect((await read('BYR-A')).text).not.toMatch(/in part/);
    t.transaction('BYR-C', { deviceFingerprint: DEVICE }, day(1));
    for (let i = 0; i < 120; i++) t.transaction('BYR-C', { deviceFingerprint: `invented-${i}-x7` }, day(10));
    await record('BYR-C');
    expect((await read('BYR-A')).links.map(l => l.buyerId)).toEqual(['BYR-C']);
  });
  it('a device that could not be read stays open, for the buyer and for the others', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); t.transaction('BYR-B', { deviceFingerprint: DEVICE_2 }); t.transaction('BYR-B', { deviceFingerprint: 'short' });
    await record('BYR-A', 'BYR-B');
    expect(await state('BYR-B')).toEqual(['unknown', ['unreadable']]);
    expect((await read('BYR-B')).unreadable).toEqual(['device']);
    expect(await state('BYR-A')).toEqual(['unknown', ['others_unreadable']]);
    expect(JSON.stringify(t.stored())).not.toContain('short');
  });
  it('an address that could not be read is told, but it would have linked nobody', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE, shippingAddress: 'Leeds' }); t.transaction('BYR-B', { deviceFingerprint: DEVICE_2 });
    await record('BYR-A', 'BYR-B');
    expect(await read('BYR-A')).toMatchObject({ answer: 'none', open: [], unreadable: ['shippingAddress'] });
    expect(await state('BYR-B')).toEqual(['none', []]);
  });
  it('"none" names the source and only what it holds', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); t.checkout('BYR-A', { cardFingerprint: hashed('cfp', 'a') }); await record('BYR-A');
    const [tx, pay] = [await read('BYR-A'), await read('BYR-A', 'pay_checkouts')];
    expect([tx.answer, pay.answer]).toEqual(['none', 'none']);
    expect(tx.text).toMatch(/transactions/); expect(tx.text).toMatch(/device/); expect(tx.text).not.toMatch(/card|Payments|simulated/);
    expect(pay.text).toMatch(/Payments/); expect(pay.text).toMatch(/card or device/); expect(pay.text).toMatch(/simulated/);
    t.transaction('BYR-I', {}); await record('BYR-I');
    expect((await read('BYR-I')).text).not.toMatch(/card/);
  });
  it('rows under an id with an outer space, tab or hard space are read under the id itself', async () => {
    for (const d of [1, 5]) for (const id of ['BYR-A', 'B ', '\tY', 'Z\u00a0', ' W ']) t.transaction(id, { deviceFingerprint: DEVICE }, day(d));
    await record('BYR-A');
    expect(await state()).toEqual(['unknown', ['others_not_read']]);
    expect((await read('BYR-A')).notCompared).toEqual({ count: 4, more: false });
    await record('B', 'Y ', 'Z', 'W');
    expect((await read('BYR-A')).links.map(l => l.buyerId)).toEqual(['B', 'W', 'Y', 'Z']);
    expect(await state()).toEqual(['links', []]);
    clock += 1000;
    t.transaction('Z ', { deviceFingerprint: DEVICE_2 }, new Date(clock).toISOString());
    expect([await state('Z'), await state()]).toEqual([['links', ['outdated']], ['links', ['others_not_read']]]);
  });
  it('the rows of all spellings together keep to the limit, the newest first', async () => {
    for (let i = 0; i <= LIMITS.transactions; i++) t.transaction('B', { deviceFingerprint: DEVICE_2 }, day(10));
    t.transaction('B ', { deviceFingerprint: DEVICE }, day(12)); t.transaction(' B', { deviceFingerprint: `${DEVICE}old` }, day(1));
    expect((await recordBuyer({ buyerId: 'B' }, deps)).sources[0]).toMatchObject({ rows: LIMITS.transactions, values: 2, cutOff: true });
    expect(t.stored().filter(r => r.kind === 'device').some(r => r.last_seen_at === day(12))).toBe(true);
  });
  it('an id with several outer spaces cannot be read: the answer says so, and nobody loses "none" by it', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); await record('BYR-A');
    expect(await read('BYR-A')).toMatchObject({ answer: 'none', unreadIds: false });
    for (const id of ['  BYR-B', 'BYR-C\u2003', '  BYR-A']) {
      const row = t.transaction(id, { deviceFingerprint: DEVICE });
      const seen = await read('BYR-A');
      expect([id, seen.answer, seen.open, seen.unreadIds]).toEqual([id, 'none', [], true]);
      expect(seen.text).toMatch(/several outer spaces/);
      t.remove('transactions', row);
    }
    for (let i = 0; i <= MAX_UNREAD; i++) t.transaction(`  BYR-${i}`, {});
    expect(await state()).toEqual(['none', []]);
    t.sqlite.exec('DELETE FROM transactions'); t.transaction('  guest', {});
    expect((await read('BYR-A')).unreadIds).toBe(false);
  });
  it('spellings are the id with at most one sign on each side', () => {
    const all = spellingsOf('B');
    expect(all[0]).toBe('B');
    for (const id of [' B', 'B ', ' B ', '\tB', 'B\n', '\u00a0B\r']) expect(all).toContain(id);
    for (const id of ['b', '  B', 'B\u2003']) expect(all).not.toContain(id);
  });
  it('a crowd begins above ten accounts with lasting use, not at ten', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `BYR-${i}`);
    for (const id of ids) for (const d of [1, 5]) t.transaction(id, { deviceFingerprint: DEVICE }, day(d));
    await record(...ids);
    expect(await read('BYR-0')).toMatchObject({ linkCount: 9, open: [], shared: [{ kind: 'device', accounts: 10, lasting: 10, crowd: false }] });
    expect((await read('BYR-0')).links.every(l => l.accounts === 10 && l.lasting === 10)).toBe(true);
  });
  it('strangers on one device: each link tells how many accounts it stands under', async () => {
    pair('S0', 'S1');
    const once = Array.from({ length: 58 }, (_, i) => `ONCE-${i}`);
    for (const id of once) t.transaction(id, { deviceFingerprint: DEVICE });
    await record('S0', 'S1', ...once);
    expect((await read('S0')).links).toMatchObject([{ buyerId: 'S1', accounts: 60, lasting: 2 }]);
  });
  it('a failed look at who was read in part, or at ids, is no all-clear', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); await record('BYR-A');
    for (const sign of ['AS unreadable', 'AS raw_id']) {
      for (const broken of [async () => { throw new Error('x'); }, async () => [{}]]) {
        const db = { ...t.db, raw: async (sql, params) => (sql.includes(sign) ? broken() : t.db.raw(sql, params)) };
        expect(await read('BYR-A', 'transactions', { db })).toMatchObject({ answer: 'unknown', open: ['others_not_known'] });
      }
    }
  });
  it('more ids than are counted, none of them of a buyer, still count as not read', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); await record('BYR-A');
    for (let i = 0; i <= MAX_UNREAD; i++) t.transaction(`${'x'.repeat(201)}${i}`, {});
    expect(await read('BYR-A')).toMatchObject({ answer: 'unknown', open: ['others_not_read'], notCompared: { count: 0, more: true } });
  });
  it('a stored fingerprint in another form is no answer', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }); await record('BYR-A');
    t.sqlite.exec("UPDATE buyer_fingerprints SET fingerprint = 'dev-4f9a7c31b2' WHERE kind = 'device'");
    expect(await read('BYR-A')).toMatchObject({ answer: 'unavailable', reason: 'not_the_query' });
  });
  it('more values than one look takes is cut off; shared devices come first, whatever else was used since', async () => {
    t.transaction('BYR-A', { deviceFingerprint: DEVICE }, day(1)); t.transaction('BYR-B', { deviceFingerprint: DEVICE }, day(1)); await record('BYR-A', 'BYR-B');
    // three readings that were cut off leave more values than one look takes
    for (let n = 0; n < 3; n++) {
      for (let i = 0; i <= LIMITS.transactions; i++) t.transaction('BYR-A', { deviceFingerprint: `inv-${n}-${i}-x7`, ipAddress: `81.${n}.${i % 250}.7` }, day(5 + n));
      clock += 1000; await record('BYR-A');
    }
    expect(t.stored().filter(r => r.buyer_id === 'BYR-A').length).toBeGreaterThan(MAX_OWN);
    t.sqlite.exec("UPDATE buyer_fingerprints SET cut_off = 0 WHERE kind = 'read'");
    const seen = await read('BYR-A');
    expect([seen.open, seen.links.map(l => l.buyerId)]).toEqual([['cut_off'], ['BYR-B']]);
  });
  it('a checkout that was changed after the reading makes it outdated, also when it was made before', async () => {
    const id = t.checkout('BYR-A', { cardFingerprint: hashed('cfp', 'a') }); await record('BYR-A');
    t.updated('pay_checkouts', id, new Date(clock + 1000).toISOString());
    expect((await read('BYR-A', 'pay_checkouts')).open).toEqual(['outdated']);
  });
  it('another key: nothing recorded under the old one is compared', async () => {
    pair(); await record('BYR-A', 'BYR-B');
    expect(await read('BYR-A', 'transactions', { key: OTHER_KEY })).toMatchObject({ answer: 'unknown', reason: 'recorded_with_another_key' });
    clock += 1000;
    await recordBuyer({ buyerId: 'BYR-A' }, { ...deps, key: OTHER_KEY });
    expect(await state('BYR-A', { key: OTHER_KEY })).toEqual(['unknown', ['others_not_read']]);
  });
  it('another key and a reading that was cut off: the old fingerprints stay in the table and are not compared', async () => {
    pair(); await record('BYR-A', 'BYR-B');
    for (let i = 0; i <= LIMITS.transactions; i++) t.transaction('BYR-A', { deviceFingerprint: DEVICE_2 }, day(10));
    clock += 1000;
    await recordBuyer({ buyerId: 'BYR-A' }, { ...deps, key: OTHER_KEY });
    expect(new Set(t.stored().filter(r => r.buyer_id === 'BYR-A' && r.kind === 'device').map(r => r.key_id)).size).toBe(2);
    expect(await read('BYR-A', 'transactions', { key: OTHER_KEY })).toMatchObject({ links: [], shared: [] });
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
    for (const nobody of [undefined, null, {}, 'BYR-A', { buyerId: null }]) {
      expect(await recordBuyer(nobody, deps)).toEqual({ buyerId: null, at: null, status: 'refused', reason: 'buyer_not_given', sources: [] });
      expect((await linksOfBuyer(nobody, deps)).buyerId).toBeNull();
      expect((await deleteBuyer(nobody, deps)).status).toBe('refused');
    }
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
  expect(await deleteBuyer({ buyerId: 'BYR-A' }, deps)).toMatchObject({ status: 'deleted', reason: null, deleted: 3 });
  expect(new Set(t.stored().map(r => r.buyer_id))).toEqual(new Set(['BYR-B']));
  expect((await read('BYR-B')).links).toEqual([]);
  expect(await deleteBuyer({ buyerId: '' }, deps)).toMatchObject({ status: 'refused', reason: 'buyer_not_given', deleted: null });
  expect(await deleteBuyer({ buyerId: 'BYR-B' }, { ...deps, isPostgres: () => false })).toMatchObject({ status: 'unavailable', reason: 'not_postgres', deleted: null });
});

it('a reading that is under way brings a deleted buyer back: the caller is told to delete again, and that helps', async () => {
  pair(); await record('BYR-A', 'BYR-B');
  clock += 1000;
  let deletion;
  const db = { ...t.db, query: async (...args) => { const rows = await t.db.query(...args); deletion ??= await deleteBuyer({ buyerId: 'BYR-A' }, deps); return rows; } };
  await recordBuyer({ buyerId: 'BYR-A' }, { ...deps, db });
  expect(deletion).toMatchObject({ status: 'deleted', deleted: 3 });
  expect(deletion.text).toMatch(/delete.* again/i);
  expect(t.stored().some(r => r.buyer_id === 'BYR-A')).toBe(true);
  await deleteBuyer({ buyerId: 'BYR-A' }, deps);
  expect(t.stored().some(r => r.buyer_id === 'BYR-A')).toBe(false);
});
it('the time of a reading is that of the database, whatever the clock of this machine says', async () => {
  t.transaction('BYR-A', { deviceFingerprint: DEVICE }, day(20));
  const wrong = { ...deps, now: () => Date.parse(day(1)) };
  expect((await recordBuyer({ buyerId: 'BYR-A' }, wrong)).at).toBe(day(20));
  const seen = await linksOfBuyer({ buyerId: 'BYR-A' }, wrong);
  expect([seen.readAt, seen.sources[0].recordedAt, seen.sources[0].open]).toEqual([day(20), day(20), []]);
  const db = { ...t.db, raw: async (sql, params) => { if (sql.includes('CURRENT_TIMESTAMP')) throw new Error('x'); return t.db.raw(sql, params); } };
  const lost = await recordBuyer({ buyerId: 'BYR-A' }, { ...deps, db });
  expect([lost.at, lost.status, lost.reason]).toEqual([null, 'unavailable', 'query_failed']);
  expect((await linksOfBuyer({ buyerId: 'BYR-A' }, { ...deps, db })).readAt).toBeNull();
});
it('a reason is a code, never the words of an error', () => {
  for (const error of [new Error(`secret ${DEVICE}`), { code: `secret ${DEVICE}` }, { code: DEVICE }, { code: 7 }, null, undefined]) expect(codeOf(error)).toBe('failed');
  expect(codeOf({ code: 'query_failed' })).toBe('query_failed');
});
