// seller plan S2 Task 4: recording the link assessment. The statements run on SQLite (helpers/sqlite-db.js).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { recordLinkAssessment, saveAtSignUp } from '../record.js';
import { assessLinks, MAX_LISTED } from '../assess.js';
import { fingerprintsOf } from '../fingerprint.js';
import { createLinkStore } from '../store.js';
import { KEY, sqliteDb } from './helpers/sqlite-db.js';

const env = { PAYMENTS_HASH_KEY: KEY };
const TAX = '918273645', MAIL = 'ann.bluebird@bluebird-toys.co.uk', PHONE = '+442079460958';
const FIELDS = ['version', 'at', 'status', 'reason', 'links', 'linkCount', 'crowds', 'crowdCount', 'group', 'groupPartial', 'blocked', 'notCompared', 'notComparedMore', 'unreadableKinds', 'different', 'missing', 'partial', 'simulated'];
let t, warn;
beforeEach(() => { t = sqliteDb(); warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { t.sqlite.close(); vi.restoreAllMocks(); });
const record = async (sellerId, over = {}) => {
  const { assessed, stored } = recordLinkAssessment({ db: t.db, sellerId, env, isPostgres: () => true, ...over });
  const a = await assessed;
  await stored;
  return a;
};
const signUp = async (id, data, over) => { t.put(id, data); return record(id, over); };

describe('recordLinkAssessment', () => {
  it('finds the blocked seller, and stores the answer in this one field without a value or a fingerprint', async () => {
    await signUp('SLR1', { taxId: TAX, email: MAIL, status: 'BLOCKED' });
    const a = await signUp('SLR2', { taxId: TAX, email: MAIL, website: 'nonsense', kept: 1 });
    expect(Object.keys(a)).toEqual(FIELDS);
    expect(a).toMatchObject({
      version: 'seller-links-v1', status: 'done', reason: null, linkCount: 1, crowds: [], crowdCount: 0, groupPartial: false, blocked: 'linked_to_blocked', missing: 0, partial: false, simulated: false,
      links: [{ sellerId: 'SLR1', strength: 'strong', kinds: ['taxId', 'email'], blocked: true }], group: { status: 'done', memberCount: 1, nearestBlocked: 1 }, different: { taxId: 1, email: 1 },
    });
    const { linkAssessment, ...rest } = t.row('SLR2');
    expect(linkAssessment).toEqual(a);
    expect(rest).toEqual({ sellerId: 'SLR2', status: 'ACTIVE', taxId: TAX, email: MAIL, website: 'nonsense', kept: 1 });
    expect(JSON.stringify(a)).not.toMatch(/slk_|918273645|bluebird|nonsense/i);
    expect(t.row('SLR1').linkAssessment).toMatchObject({ linkCount: 0 }); // others are not computed again
    expect(warn).not.toHaveBeenCalled();
  });

  it('two sign-ups at the same moment: at least one finds the other, whoever is faster', async () => {
    for (const slow of ['A', 'B', null]) {
      t.sqlite.exec('DELETE FROM sellers; DELETE FROM seller_fingerprints');
      t.put('A', { taxId: TAX }); t.put('B', { taxId: TAX });
      const db = (id) => ({ ...t.db, run: async (...a) => { if (id === slow) await new Promise(r => setTimeout(r, 5)); return t.db.run(...a); } });
      const both = await Promise.all(['A', 'B'].map(id => record(id, { db: db(id) })));
      expect([slow, both.some(a => a.linkCount === 1)]).toEqual([slow, true]);
    }
  });

  const start = (id, over) => saveAtSignUp({ db: t.db, sellerId: id, env, isPostgres: () => true, ...over });
  it('two sign-ups whose runs overlap know each other, whichever ends first', async () => {
    for (const order of [['A', 'B'], ['B', 'A']]) {
      t.sqlite.exec('DELETE FROM sellers; DELETE FROM seller_fingerprints');
      for (const id of ['A', 'B']) { t.put(id, { taxId: TAX, status: 'EVALUATING' }); await start(id); }
      for (const id of order) expect([order, id, await record(id)]).toMatchObject([order, id, { linkCount: 1, notCompared: 0, notComparedMore: false }]);
    }
  });
  it('a start save that arrives after the end changes nothing; one that never arrives leaves the other counted as unread', async () => {
    const before = { taxId: '555443322' };
    t.put('A', { taxId: TAX });
    let release;
    const late = new Promise(r => { release = r; });
    const slow = start('A', { before, db: { ...t.db, run: async (...a) => { await late; return t.db.run(...a); } } });
    await new Promise(r => setTimeout(r, 5));
    t.put('B', { taxId: TAX });
    expect(await record('B')).toMatchObject({ linkCount: 0, notCompared: 1 });
    const end = await record('A', { before });
    expect(end).toMatchObject({ linkCount: 1, notCompared: 0 });
    const prints = t.prints().map(p => [p.seller_id, p.fingerprint, p.last_seen_at, p.ended_at]);
    release();
    await slow;
    expect(t.prints().map(p => [p.seller_id, p.fingerprint, p.last_seen_at, p.ended_at])).toEqual(prints);
    expect((await createLinkStore({ db: t.db, isPostgres: () => true }).ownOf('A')).own.filter(p => p.current).map(p => p.fingerprint)).toEqual(fingerprintsOf({ taxId: TAX }, { key: KEY }).map(p => p.fingerprint));
  });
  it('the start save never rejects, stops at its limit, logs codes only, and does nothing without key or Postgres', async () => {
    t.put('A', { taxId: TAX });
    const boom = async () => { throw Object.assign(new Error(TAX), { code: '23505' }); };
    for (const [over, code] of [[{ db: { ...t.db, run: boom } }, 'query_failed'], [{ db: { ...t.db, run: () => new Promise(() => {}) }, limitMs: 20 }, 'timeout'], [{ db: null }, 'failed'], [{ now: () => NaN }, 'failed']]) {
      warn.mockClear();
      await expect(start('A', over)).resolves.toBeUndefined();
      expect(warn.mock.calls).toEqual([['[LinkAssessment] not saved at sign-up:', code]]);
    }
    warn.mockClear();
    await start('A', { env: {} }); await start('A', { isPostgres: () => false }); await start('GONE');
    await expect(saveAtSignUp()).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(t.prints()).toEqual([]);
  });

  it('does not overwrite a newer answer, and leaves a status that was set meanwhile', async () => {
    t.put('SLR1', { taxId: TAX });
    let release;
    const late = new Promise(r => { release = r; });
    const old = recordLinkAssessment({ db: { ...t.db, run: async (sql, p) => { if (sql.startsWith('UPDATE sellers')) await late; return t.db.run(sql, p); } }, sellerId: 'SLR1', env, isPostgres: () => true });
    const first = await old.assessed;
    t.put('SLR1', { taxId: TAX, status: 'BLOCKED' });
    const newer = await record('SLR1');
    expect(newer.at > first.at).toBe(true);
    release();
    await old.stored;
    expect(t.row('SLR1')).toMatchObject({ status: 'BLOCKED', linkAssessment: { at: newer.at } });
  });

  it('two changes in one millisecond have two times', async () => {
    const now = () => Date.parse('2090-01-01T00:00:00.000Z');
    const [a, b] = [await signUp('SLR1', { taxId: TAX }, { now }), await signUp('SLR1', { taxId: '918273646' }, { now })];
    expect(b.at > a.at).toBe(true);
    expect(t.row('SLR1').linkAssessment).toEqual(b);
  });

  it('runs after a change only when a compared detail was altered', async () => {
    const before = { sellerId: 'SLR1', taxId: TAX, email: MAIL };
    for (const [change, runs] of [[{ businessCategory: 'TOYS', kycVerified: true }, false], [{ email: ` ${MAIL.toUpperCase()} ` }, false], [{ taxId: '555443322' }, true], [{ email: '' }, true], [{ accountNumber: '4417882903' }, true]]) {
      const after = { ...before, ...change };
      const a = await signUp('SLR1', after, { before, after });
      expect([change, a !== null, 'linkAssessment' in t.row('SLR1')]).toEqual([change, runs, runs]);
    }
  });

  it('the details before a change are kept as old ones, also of a seller who was never read', async () => {
    const before = { sellerId: 'OLD', taxId: TAX, status: 'BLOCKED' }, after = { ...before, taxId: '555443322' };
    await signUp('OLD', after, { before, after });
    const own = (await createLinkStore({ db: t.db, isPostgres: () => true }).ownOf('OLD')).own;
    expect(own.filter(p => p.current).map(p => p.fingerprint)).toEqual(fingerprintsOf(after, { key: KEY }).map(p => p.fingerprint));
    expect(own).toHaveLength(2);
    expect((await signUp('NEW', { taxId: TAX })).links).toMatchObject([{ sellerId: 'OLD', blocked: true, current: false }]);
    // all details taken away
    const none = { sellerId: 'OLD', status: 'BLOCKED' };
    expect(await signUp('OLD', none, { before: after, after: none })).toMatchObject({ status: 'done', different: { taxId: 2 } });
    expect((await createLinkStore({ db: t.db, isPostgres: () => true }).ownOf('OLD')).own.map(p => p.current)).toEqual([false, false]);
    // an onboarding that replaced a row has only `before`
    await signUp('AGAIN', { taxId: '918273999' }, { before: { taxId: '918273998' } });
    expect(t.row('AGAIN').linkAssessment.different).toEqual({ taxId: 2 });
  });

  it('without a key nobody can tell whether a detail was altered, so it runs and says off', async () => {
    const before = { sellerId: 'SLR1', taxId: TAX }, after = { ...before, businessCategory: 'TOYS' };
    expect(await signUp('SLR1', after, { before, after, env: {} })).toMatchObject({ status: 'off' });
  });

  it('the simulated mark is that of the row, and the worlds stay apart', async () => {
    await signUp('SLR1', { taxId: TAX, simulated: true, status: 'BLOCKED' });
    expect(await signUp('SLR2', { taxId: TAX, simulated: 'true' })).toMatchObject({ simulated: false, linkCount: 0, blocked: null });
    expect(t.row('SLR1').linkAssessment.simulated).toBe(true);
  });

  it('says which stated details cannot be compared', async () => {
    expect((await signUp('SLR1', { taxId: { a: 1 }, email: MAIL })).unreadableKinds).toEqual(['taxId']);
  });
});

describe('no answer never reads as "nothing found"', () => {
  const open = (a) => expect(a).toMatchObject({ groupPartial: true, blocked: null, linkCount: null, crowdCount: null, group: null, missing: null, partial: null, notCompared: null, notComparedMore: null });

  it('without a key it is off, and nothing is saved', async () => {
    for (const [value, reason] of [[undefined, 'hash_key_missing'], ['short', 'hash_key_invalid']]) {
      const a = await signUp('SLR1', { taxId: TAX }, { env: { PAYMENTS_HASH_KEY: value } });
      expect(a).toMatchObject({ status: 'off', reason });
      open(a);
      expect(t.row('SLR1').linkAssessment).toEqual(a);
    }
    expect(t.prints()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('migration 034 is not applied', async () => {
    t.sqlite.close(); t = sqliteDb({ migrated: false });
    const a = await signUp('SLR1', { taxId: TAX });
    expect(a).toMatchObject({ status: 'unavailable', reason: 'migration_034_missing', simulated: false });
    open(a);
    expect(t.row('SLR1').linkAssessment).toEqual(a);
    expect(warn.mock.calls).toEqual([['[LinkAssessment] unavailable:', 'migration_034_missing']]);
  });

  it('a failing or hanging database, or another one: never rejects, in time, codes only', async () => {
    t.put('SLR1', { taxId: TAX });
    const hang = () => new Promise(() => {});
    const boom = async () => { throw Object.assign(new Error(`Key (taxId)=(${TAX})`), { code: '23505' }); };
    const cases = [[{ db: { ...t.db, raw: hang } }, 'timeout'], [{ db: { ...t.db, run: hang } }, 'timeout'], [{ db: { ...t.db, getById: hang } }, 'timeout'], [{ db: { ...t.db, getById: boom } }, '23505'],
      [{ db: { ...t.db, raw: boom } }, 'query_failed'], [{ db: null }, 'failed'], [{ isPostgres: () => false }, 'not_postgres'], [{ sellerId: 'SLR9' }, 'seller_missing'], [{ now: () => NaN }, 'failed']];
    for (const [over, reason] of cases) {
      const start = performance.now();
      const { assessed, stored } = recordLinkAssessment({ db: t.db, sellerId: 'SLR1', env, isPostgres: () => true, limitMs: 60, ...over });
      const a = await assessed;
      await expect(stored).resolves.toBeUndefined();
      expect(performance.now() - start).toBeLessThan(60 + 40);
      expect([reason, a.status, a.reason]).toEqual([reason, 'unavailable', reason]);
      open(a);
    }
    await recordLinkAssessment().stored;
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TAX);
  });

  it('a run that was given up asks nothing more', async () => {
    t.put('SLR1', { taxId: TAX });
    const db = { ...t.db, getById: async (...a) => { await new Promise(r => setTimeout(r, 40)); return t.db.getById(...a); } };
    expect((await record('SLR1', { db, limitMs: 20 })).reason).toBe('timeout');
    await new Promise(r => setTimeout(r, 60));
    expect(t.prints()).toEqual([]);
  });

  it('the group takes too long: the direct answer is stored and the open circle is said', async () => {
    await signUp('SLR1', { taxId: TAX, status: 'BLOCKED' });
    await signUp('SLR3', { taxId: '555443322' });
    const slowGroup = { ...t.db, raw: (sql, p) => (sql.includes('AS holders') ? new Promise(() => {}) : t.db.raw(sql, p)) };
    for (const [id, taxId, blocked] of [['SLR2', TAX, 'linked_to_blocked'], ['SLR4', '555443322', null]]) {
      const a = await signUp(id, { taxId }, { db: slowGroup, limitMs: 100 });
      expect(a).toMatchObject({ status: 'done', reason: null, linkCount: 1, blocked, groupPartial: true, group: { status: 'unavailable' } });
      expect(t.row(id).linkAssessment).toEqual(a);
    }
  });

  it('fingerprints that should be there and are not, or a seller that is gone', async () => {
    const seller = { sellerId: 'SLR1', taxId: TAX };
    const run = () => assessLinks({ sellerId: 'SLR1', seller, prints: fingerprintsOf(seller, { key: KEY }), at: 'x', store: createLinkStore({ db: t.db, isPostgres: () => true }), groupUntil: performance.now() + 1000 });
    t.put('SLR1', seller);
    expect(await run()).toMatchObject({ status: 'unavailable', reason: 'fingerprints_missing' });
    await record('SLR1');
    expect((await run()).status).toBe('done');
    t.sqlite.exec('DELETE FROM sellers');
    expect(await run()).toMatchObject({ status: 'unavailable', reason: 'seller_missing' });
  });

  it('a seller who was never read: said until it was read', async () => {
    t.put('OLD', { taxId: TAX, status: 'BLOCKED' }); t.put('BLANK'); t.put('OTHERWORLD', { taxId: TAX, simulated: true });
    expect(await signUp('NEW', { taxId: TAX })).toMatchObject({ status: 'done', blocked: null, linkCount: 0, notCompared: 1, notComparedMore: false });
    await record('OLD');
    expect(await record('NEW')).toMatchObject({ blocked: 'linked_to_blocked', notCompared: 0, notComparedMore: false });
    // without a detail there is nothing to compare with
    t.put('OLD2', { taxId: '555443322' });
    expect(await signUp('NONE', {})).toMatchObject({ status: 'done', notCompared: 0 });
  });
  it('counting them fails or takes too long: unknown, and the links are found all the same', async () => {
    await signUp('OLD', { taxId: TAX, status: 'BLOCKED' });
    for (const answer of [() => new Promise(() => {}), async () => { throw new Error('x'); }]) {
      const db = { ...t.db, raw: (sql, p) => (sql.includes('unread') ? answer() : t.db.raw(sql, p)) };
      expect(await signUp('NEW', { taxId: TAX }, { db, limitMs: 200 })).toMatchObject({ status: 'done', blocked: 'linked_to_blocked', notCompared: null, notComparedMore: null, groupPartial: false });
    }
  });
  it('others that are gone are counted', async () => {
    await signUp('SLR1', { taxId: TAX, status: 'BLOCKED' });
    t.sqlite.exec('DELETE FROM sellers');
    expect(await signUp('SLR2', { taxId: TAX })).toMatchObject({ status: 'done', linkCount: 0, missing: 1 });
  });
  it('own details read in part', async () => {
    t.put('SLR1');
    const store = { ...createLinkStore({ db: t.db, isPostgres: () => true }), ownOf: async () => ({ own: [], different: { taxId: 2000 }, partial: true, missing: 0 }) };
    expect(await assessLinks({ sellerId: 'SLR1', seller: {}, prints: [], at: 'x', store, groupUntil: performance.now() + 1000 })).toMatchObject({ status: 'unavailable', reason: 'own_details_partial', blocked: null, partial: true, linkCount: 0 });
  });
});

it('lists 50 and tells the true number, blocked sellers first', async () => {
  const print = { kind: 'taxId', fingerprint: 'f', current: true };
  const own = Array.from({ length: 10 }, (_, i) => ({ ...print, fingerprint: `f${i}` }));
  const others = Array.from({ length: 90 }, (_, i) => ({ sellerId: `SLR${String(i).padStart(2, '0')}`, simulated: false, blocked: i === 89, fingerprints: [own[Math.floor(i / 9)]] }));
  const store = {
    ownOf: async () => ({ own, different: {}, partial: false, missing: 0 }), countsOf: async () => ({ counts: own.map(o => ({ ...o, count: 10, blocked: false })), missing: 0 }),
    othersSharing: async () => ({ others, missing: 0 }), neighbours: async (ids) => ({ links: ids.includes('ME') ? others.map(o => ({ from: 'ME', sellerId: o.sellerId, strength: 'strong', kinds: ['taxId'], blocked: o.blocked, simulated: false, current: true })) : [], missing: 0, partial: false }),
  };
  const a = await assessLinks({ sellerId: 'ME', seller: {}, prints: [], at: 'x', store, groupUntil: performance.now() + 1000 });
  expect([a.links.length, a.linkCount, a.group.members.length, a.group.memberCount, MAX_LISTED]).toEqual([50, 90, 50, 90, 50]);
  expect([a.links[0].sellerId, a.links[1].sellerId, a.group.members[0].sellerId]).toEqual(['SLR89', 'SLR00', 'SLR89']);
});

it('blockStatusOf reads the status as it is now', async () => {
  const store = createLinkStore({ db: t.db, isPostgres: () => true });
  t.put('SLR1'); t.put('SLR2', { blockedBefore: true });
  expect(await store.blockStatusOf(['SLR2', 'SLR1', 'SLR1', 'GONE'])).toEqual({ sellers: [{ sellerId: 'SLR1', status: 'ACTIVE', blocked: false }, { sellerId: 'SLR2', status: 'ACTIVE', blocked: true }], missing: 1 });
  t.put('SLR1', { status: 'BLOCKED' });
  expect((await store.blockStatusOf(['SLR1'])).sellers[0].blocked).toBe(true);
  expect(await store.blockStatusOf([])).toEqual({ sellers: [], missing: 0 });
  for (const ids of [undefined, [''], Array(201).fill('x')]) await expect(store.blockStatusOf(ids)).rejects.toMatchObject({ code: 'input_invalid' });
  await expect(createLinkStore({ db: { raw: async () => [{ seller_id: 'OTHER', status: 'ACTIVE', blocked_before: null }] }, isPostgres: () => true }).blockStatusOf(['SLR1'])).rejects.toMatchObject({ code: 'not_the_query' });
});
