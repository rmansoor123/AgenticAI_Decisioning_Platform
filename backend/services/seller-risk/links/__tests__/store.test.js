// seller plan S2 Task 2: the store. The statements run on an in-memory SQLite with the table of the migration, through an adapter that
// answers as Postgres does (booleans, parsed jsonb, GREATEST and LEAST). ONLY REAL POSTGRES CAN SHOW, and the controller's script checks:
// the types it infers for the parameters, timestamptz, jsonb, the row count of the conditional upsert, code 42P01, the use of the index.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { createRng } from '../../../ato/simulator/rng.js';
import migration from '../../../../shared/common/migrations/034-seller-fingerprints.js';
import { createLinkStore, MAX_OWN, MAX_ROWS, MAX_SAVED } from '../store.js';
import { linksOf, blockedLinkOf } from '../rules.js';
import { groupOf } from '../groups.js';

const T1 = '2026-12-01T00:00:00.000Z', T2 = '2026-12-02T00:00:00.000Z', T3 = '2026-12-03T00:00:00.000Z';
const REAL = { simulated: false };
/** 'taxId:7' -> a value in the form of a real fingerprint. */
function print(text) {
  const [kind, n = 0] = text.split(':');
  return { kind, fingerprint: `slk_${Number(n).toString(16).padStart(32, '0').replace(/[0-9a-f]/g, c => 'abcdefghijklmnop'[parseInt(c, 16)])}` };
}
const prints = (...texts) => texts.map(print);

let sqlite, db, store, asked;
beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE sellers (seller_id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  migration.up(sqlite);
  sqlite.function('greatest', (a, b) => (a > b ? a : b));
  sqlite.function('least', (a, b) => (a < b ? a : b));
  asked = [];
  const bind = (sql, params) => {
    asked.push({ sql, params });
    return params.map(p => (typeof p === 'boolean' ? Number(p) : p));
  };
  const back = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, ['simulated', 'is_current'].includes(k) ? v === 1 : k === 'blocked_before' && v !== null ? JSON.parse(v) : v]));
  db = {
    raw: async (sql, params) => sqlite.prepare(sql).all(...bind(sql, params)).map(back),
    run: async (sql, params) => ({ changes: sqlite.prepare(sql).run(...bind(sql, params)).changes }),
  };
  store = createLinkStore({ db, isPostgres: () => true });
});
afterEach(() => {
  for (const { sql, params } of asked) {
    expect(sql.split('?').length - 1).toBe(params.length);
    if (sql.startsWith('SELECT')) expect(sql).toMatch(/LIMIT \?$/);
    expect(sql).not.toMatch(/slk_|SLR/);
  }
  sqlite.close();
});

const seller = (id, data = {}) => sqlite.prepare('INSERT OR REPLACE INTO sellers VALUES (?, ?)').run(id, JSON.stringify({ status: 'ACTIVE', ...data }));
async function put(id, texts, { at = T1, simulated = false, ...data } = {}) {
  seller(id, data);
  return store.saveFingerprints(id, prints(...texts), { simulated, at });
}
const stored = () => sqlite.prepare('SELECT * FROM seller_fingerprints ORDER BY seller_id, kind, fingerprint').all();
const codeOf = (promise) => promise.then(() => 'no error', e => e.code);
/** What Task 4 does for one seller. */
async function linksFor(id, simulated = false) {
  const own = await store.ownOf(id);
  const counts = await store.countsOf(own, { simulated, sellerId: id });
  return linksOf({ sellerId: id, simulated, own, counts, others: await store.othersSharing(id, { simulated, own, counts }) });
}

describe('saveFingerprints', () => {
  it('keeps the first time, moves the last one and deletes nothing', async () => {
    expect(await put('SLR1', ['email:1', 'phone:1'])).toEqual({ saved: 2 });
    expect(await put('SLR1', ['email:1', 'phone:2'], { at: T2 })).toEqual({ saved: 2 });
    expect(stored().map(r => [r.kind, r.fingerprint, r.first_seen_at, r.last_seen_at])).toEqual([
      ['email', print('email:1').fingerprint, T1, T2], ['phone', print('phone:1').fingerprint, T1, T1], ['phone', print('phone:2').fingerprint, T2, T2],
    ]);
    expect((await store.ownOf('SLR1')).map(p => p.current)).toEqual([true, false, true]);
  });
  it('a save that arrives late does not make old details current', async () => {
    await put('SLR1', ['email:2'], { at: T2 });
    await put('SLR1', ['email:1', 'email:2'], { at: T1 });
    expect(stored().map(r => [r.first_seen_at, r.last_seen_at])).toEqual([[T1, T1], [T1, T2]]);
    expect((await store.ownOf('SLR1')).map(p => p.current)).toEqual([false, true]);
  });
  it('writes a repeated value once; an empty list changes nothing', async () => {
    expect(await put('SLR1', ['email:1', 'email:1'])).toEqual({ saved: 1 });
    const before = stored();
    expect(await put('SLR1', [], { at: T3 })).toEqual({ saved: 0 });
    expect(stored()).toEqual(before);
  });
  it('a row of the other world is not taken over', async () => {
    await put('SLR1', ['email:1']);
    expect(await codeOf(put('SLR1', ['email:1'], { simulated: true, at: T2 }))).toBe('not_saved');
    expect(stored()).toMatchObject([{ simulated: 0, last_seen_at: T1 }]);
    expect(await codeOf(put('SLR1', ['phone:1'], { simulated: true, at: T2 }))).toBe('no error');
    expect(await codeOf(store.ownOf('SLR1'))).toBe('mixed_worlds');
    expect(await codeOf(store.neighbours(['SLR1']))).toBe('mixed_worlds');
  });
  it('refuses a readable value, an unknown kind, too many, and missing options', async () => {
    const good = prints('email:1');
    for (const list of [null, [{ kind: 'email', fingerprint: 'a@b.example' }], [{ kind: 'country', fingerprint: good[0].fingerprint }], new Array(1), Array.from({ length: MAX_SAVED + 1 }, (_, i) => print(`email:${i}`))]) {
      expect(await codeOf(store.saveFingerprints('SLR1', list, { ...REAL, at: T1 }))).toBe('input_invalid');
    }
    for (const options of [undefined, { at: T1 }, REAL, { ...REAL, at: 'yesterday' }]) expect(await codeOf(store.saveFingerprints('SLR1', good, options))).toBe('input_invalid');
    expect(await codeOf(store.saveFingerprints('', good, { ...REAL, at: T1 }))).toBe('input_invalid');
    expect(asked).toEqual([]);
  });
});

it('deleteFingerprints takes all rows of this seller only', async () => {
  await put('SLR1', ['email:1', 'phone:1']); await put('SLR2', ['email:1']);
  expect(await store.deleteFingerprints('SLR1')).toEqual({ deleted: 2 });
  expect(stored().map(r => r.seller_id)).toEqual(['SLR2']);
  expect(await store.deleteFingerprints('SLR1')).toEqual({ deleted: 0 });
  expect(await codeOf(store.deleteFingerprints(undefined))).toBe('input_invalid');
});

describe('countsOf and othersSharing', () => {
  it('count the sellers of the same world, this one included', async () => {
    await put('SLR1', ['email:1', 'phone:1']); await put('SLR2', ['email:1']); await put('SLR3', ['email:1'], { simulated: true });
    const own = await store.ownOf('SLR1');
    expect(await store.countsOf(own, { ...REAL, sellerId: 'SLR1' })).toEqual([{ ...print('email:1'), count: 2 }, { ...print('phone:1'), count: 1 }]);
    expect((await store.othersSharing('SLR1', REAL)).map(o => o.sellerId)).toEqual(['SLR2']);
    expect(await codeOf(store.othersSharing('SLR1', { simulated: true }))).toBe('mixed_worlds');
  });
  it('read the block status by the rule of the onboarding, now or before', async () => {
    await put('SLR1', ['taxId:1']);
    await put('SLR2', ['taxId:1'], { status: 'BLOCKED' }); await put('SLR3', ['taxId:1'], { blockedBefore: true });
    await put('SLR4', ['taxId:1'], { blockedBefore: false }); await put('SLR5', ['taxId:1'], { blockedBefore: 'true' }); await put('SLR6', ['taxId:1'], { status: null });
    expect((await store.othersSharing('SLR1', REAL)).map(o => [o.sellerId, o.blocked])).toEqual([['SLR2', true], ['SLR3', true], ['SLR4', false], ['SLR5', false], ['SLR6', false]]);
  });
  it('load no row of a crowd value, but every value of a seller below the limit', async () => {
    for (let i = 0; i < 12; i++) await put(`SLR${i}`, ['bankAccount:1', ...(i < 6 ? ['ip:1'] : []), ...(i < 2 ? ['email:1', 'phone:1'] : [])]);
    const load = async (id) => { asked.length = 0; const r = await linksFor(id); return [r, asked.find(a => a.sql.includes('AS known'))]; };
    const [r, statement] = await load('SLR0');
    expect(r.crowds).toEqual([{ kind: 'bankAccount', count: 12, reason: null }, { kind: 'ip', count: 6, reason: null }]);
    expect(r.links).toMatchObject([{ sellerId: 'SLR1', strength: 'strong', kinds: ['email', 'phone'] }]);
    expect(statement.params.filter(p => ['bankAccount', 'ip', 'email', 'phone'].includes(p))).toEqual(['email', 'phone']);
    expect(await load('SLR11')).toEqual([{ links: [], crowds: [{ kind: 'bankAccount', count: 12, reason: null }] }, undefined]);
  });
  it('own and counts that were read before are not read again; incomplete ones are refused', async () => {
    await put('SLR1', ['email:1']); await put('SLR2', ['email:1']);
    const own = await store.ownOf('SLR1');
    const counts = await store.countsOf(own, { ...REAL, sellerId: 'SLR1' });
    asked.length = 0;
    expect(await store.othersSharing('SLR1', { ...REAL, own, counts })).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect(await codeOf(store.othersSharing('SLR1', { ...REAL, own, counts: [] }))).toBe('input_invalid');
  });
  it('say for strong kinds whether another seller with the value is blocked, by the rule of the onboarding', async () => {
    const cases = [[{ status: 'BLOCKED' }, true], [{ blockedBefore: true }, true], [{}, false], [{ status: null }, false], [{ blockedBefore: false }, false], [{ blockedBefore: 'true' }, false], [{ blockedBefore: 1 }, false], [{ status: 'blocked' }, false]];
    await put('SLR1', ['taxId:1', 'email:1'], { status: 'BLOCKED' });
    for (const [data, blocked] of cases) {
      await put('SLR2', ['taxId:1', 'email:1'], data);
      expect(await store.countsOf(await store.ownOf('SLR1'), { ...REAL, sellerId: 'SLR1' })).toEqual([{ ...print('email:1'), count: 2 }, { ...print('taxId:1'), count: 2, blocked }]);
      expect((await store.othersSharing('SLR1', REAL))[0].blocked).toBe(blocked);
    }
    await put('SLR3', ['taxId:1'], { status: 'BLOCKED', simulated: true });
    expect((await store.countsOf(prints('taxId:1'), { ...REAL, sellerId: 'SLR1' }))[0].blocked).toBe(false);
  });
  it('ten junk sign-ups do not hide the blocked seller', async () => {
    await put('SLR1', ['taxId:1'], { status: 'BLOCKED' });
    for (let i = 2; i <= 12; i++) await put(`SLR${i}`, ['taxId:1']);
    const r = await linksFor('SLR2');
    expect(r).toEqual({ links: [], crowds: [{ kind: 'taxId', count: 12, reason: 'crowd_with_blocked' }] });
    const group = await groupOf({ sellerId: 'SLR2', ...REAL, neighbours: store.neighbours });
    expect([group.status, group.members, blockedLinkOf({ ...r, group })]).toEqual(['done', [], 'near_blocked']);
    expect((await linksFor('SLR1')).crowds).toEqual([{ kind: 'taxId', count: 12, reason: null }]);
  });
  it('a crowd with a seller that is gone cannot be judged, unless a blocked one is there anyway', async () => {
    await put('SLR1', ['taxId:1']); await put('SLR2', ['taxId:1']); await put('SLR3', ['taxId:1'], { status: 'BLOCKED' });
    const counts = () => store.countsOf(prints('taxId:1'), { ...REAL, sellerId: 'SLR1' });
    sqlite.exec("DELETE FROM sellers WHERE seller_id = 'SLR2'");
    expect((await counts())[0].blocked).toBe(true);
    seller('SLR3');
    expect(await codeOf(counts())).toBe('seller_missing');
  });
  it('a value that is not stored has no count', async () => {
    expect(await codeOf(store.countsOf(prints('email:1'), { ...REAL, sellerId: 'SLR1' }))).toBe('not_the_query');
    expect(await store.countsOf([], { ...REAL, sellerId: 'SLR1' })).toEqual([]);
    for (const options of [undefined, {}, REAL, { sellerId: 'SLR1' }]) expect(await codeOf(store.countsOf([], options))).toBe('input_invalid');
  });
  it('a seller without details has no others and costs one statement', async () => {
    expect(await store.othersSharing('SLR1', REAL)).toEqual([]);
    expect(asked).toHaveLength(1);
  });
});

describe('details that were changed since', () => {
  it('still link a returning seller to the blocked one, and say so', async () => {
    await put('SLR1', ['taxId:1', 'email:1'], { status: 'BLOCKED' });
    await put('SLR1', ['taxId:9', 'email:1'], { status: 'BLOCKED', at: T2 });
    await put('SLR2', ['taxId:1'], { at: T3 });
    const { links } = await linksFor('SLR2');
    expect(links).toMatchObject([{ sellerId: 'SLR1', strength: 'strong', blocked: true, current: false }]);
    expect(await store.neighbours(['SLR2'])).toEqual([{ from: 'SLR2', ...links[0] }]);
    const group = await groupOf({ sellerId: 'SLR2', ...REAL, neighbours: store.neighbours });
    expect(group.members).toMatchObject([{ sellerId: 'SLR1', via: { current: false } }]);
    expect(blockedLinkOf({ links, group, crowds: [] })).toBe('linked_to_blocked');
  });
});

describe('neighbours', () => {
  it('two statements for many sellers, none for nobody', async () => {
    for (let i = 0; i < 60; i++) await put(`SLR${i}`, [`taxId:${Math.floor(i / 2)}`]);
    asked.length = 0;
    const rows = await store.neighbours(Array.from({ length: 60 }, (_, i) => `SLR${i}`));
    expect([rows.length, asked.length]).toEqual([60, 2]);
    expect(await store.neighbours([])).toEqual([]);
    expect(await store.neighbours(['SLR-unknown'])).toEqual([]);
    for (const ids of [undefined, [''], new Array(1), Array.from({ length: 201 }, (_, i) => `S${i}`)]) expect(await codeOf(store.neighbours(ids))).toBe('input_invalid');
  });

  it('asks for the sellers of no crowd value', async () => {
    for (let i = 0; i < 12; i++) await put(`SLR${i}`, ['bankAccount:1', ...(i < 2 ? ['taxId:1'] : [])]);
    asked.length = 0;
    expect(await store.neighbours(['SLR0', 'SLR5'])).toMatchObject([{ from: 'SLR0', sellerId: 'SLR1', kinds: ['taxId'] }]);
    expect(asked.find(q => q.sql.includes('AS known')).params.slice(1, -1)).toEqual(['taxId', print('taxId:1').fingerprint]);
  });

  it('agrees with the way for one seller, and groups with a walk over all links, on random worlds', async () => {
    const rng = createRng('seller-links-store-3');
    const kinds = ['taxId', 'document', 'email', 'phone', 'address', 'ip'];
    let links = 0, crowds = 0, old = 0;
    for (let w = 0; w < 25; w++) {
      sqlite.exec('DELETE FROM seller_fingerprints; DELETE FROM sellers');
      const ids = Array.from({ length: rng.int(5, 40) }, (_, i) => `SLR${i}`);
      const worlds = new Map(ids.map(id => [id, rng.chance(0.2)]));
      const range = rng.pick([2, 6, 20]);
      for (const id of ids) for (const at of rng.chance(0.4) ? [T1, T2] : [T1]) {
        await put(id, kinds.filter(() => rng.chance(0.5)).map(k => `${k}:${rng.int(1, range)}`), { at, simulated: worlds.get(id), status: rng.chance(0.2) ? 'BLOCKED' : 'ACTIVE' });
      }
      const single = new Map();
      for (const id of ids) { const r = await linksFor(id, worlds.get(id)); single.set(id, r.links); links += r.links.length; crowds += r.crowds.length; old += r.links.filter(l => !l.current).length; }
      for (const world of [true, false]) {
        const mine = rng.shuffle(ids.filter(id => worlds.get(id) === world));
        const sort = (rows) => rows.map(r => JSON.stringify(r)).sort();
        expect(sort(await store.neighbours(mine))).toEqual(sort(mine.flatMap(id => single.get(id).map(l => ({ from: id, ...l })))));
      }
      const input = { sellerId: ids[0], simulated: worlds.get(ids[0]) };
      expect(await groupOf({ ...input, neighbours: store.neighbours })).toEqual(await groupOf({ ...input, neighbours: async (list) => list.flatMap(from => single.get(from).map(l => ({ from, ...l }))) }));
      asked.length = 0;
    }
    for (const n of [links, crowds, old]) expect(n).toBeGreaterThan(50);
  });
});

describe('answers that are no answer', () => {
  const calls = {
    save: (s) => s.saveFingerprints('SLR1', prints('email:1'), { ...REAL, at: T1 }),
    delete: (s) => s.deleteFingerprints('SLR1'),
    own: (s) => s.ownOf('SLR1'),
    counts: (s) => s.countsOf(prints('email:1'), { ...REAL, sellerId: 'SLR1' }),
    others: (s) => s.othersSharing('SLR1', { ...REAL, own: prints('email:1'), counts: [{ ...print('email:1'), count: 2 }] }),
    neighbours: (s) => s.neighbours(['SLR1']),
  };
  const answering = (raw, run = raw, isPostgres = () => true) => createLinkStore({ db: { raw, run }, isPostgres });

  for (const [name, call] of Object.entries(calls)) {
    it(`${name}: another database, a missing table and a failed statement give a code without values`, async () => {
      let touched = false;
      expect(await codeOf(call(answering(async () => { touched = true; return []; }, undefined, () => false)))).toBe('not_postgres');
      expect(touched).toBe(false);
      const failing = (message, code) => answering(async () => { throw Object.assign(new Error(message), { code }); });
      expect(await codeOf(call(failing('relation "seller_fingerprints" does not exist', '42P01')))).toBe('migration_034_missing');
      expect(await codeOf(call(failing('relation "sellers" does not exist', '42P01')))).toBe('query_failed');
      const error = await call(failing('duplicate key (SLR1, email, secret)', '23505')).catch(e => e);
      expect([error.code, error.message, error.cause]).toEqual(['query_failed', 'seller_links_store: query_failed', undefined]);
    });
    it(`${name}: refuses an answer without the expected form`, async () => {
      for (const answer of [undefined, null, {}, 'x', [{}], [null], new Array(1), [{ seller_id: 'SLR1', data: '{}' }]]) expect(await codeOf(call(answering(async () => answer)))).toBe('not_the_query');
    });
  }

  const held = (over) => ({ seller_id: 'SLR1', ...print('email:1'), simulated: false, is_current: true, holders: 2, known: 'SLR1', status: 'ACTIVE', blocked_before: null, ...over });
  it('refuses rows that were not asked for', async () => {
    for (const row of [held({ seller_id: 'SLR9' }), held({ fingerprint: 'readable' }), held({ simulated: null }), held({ is_current: 1 })]) expect(await codeOf(calls.own(answering(async () => [row])))).toBe('not_the_query');
    for (const row of [held(print('phone:1')), held({ simulated: true })]) expect(await codeOf(calls.others(answering(async () => [row])))).toBe('not_the_query');
    for (const column of ['known', 'status', 'blocked_before']) { const row = held(); delete row[column]; expect(await codeOf(calls.others(answering(async () => [row])))).toBe('not_the_query'); }
    expect(await codeOf(calls.neighbours(answering(async () => [held({ holders: '2' })])))).toBe('not_the_query');
    expect(await codeOf(calls.counts(answering(async () => [{ ...print('email:1'), sellers: '2' }])))).toBe('not_the_query');
  });
  it('the answer about blocked sellers in a crowd must be whole', async () => {
    const count = { ...print('taxId:1'), sellers: 12 };
    const ask = (second) => codeOf(answering(async (sql) => (sql.includes('JOIN') ? second : [count])).countsOf(prints('taxId:1'), { ...REAL, sellerId: 'SLR1' }));
    const good = { ...print('taxId:1'), blocked: 0, missing: 0 };
    expect(await ask([good])).toBe('no error');
    for (const second of [[], null, [{ ...good, blocked: null }], [{ ...good, missing: undefined }], [{ ...good, ...print('taxId:2') }], [count]]) expect(await ask(second)).toBe('not_the_query');
    expect(await ask([good, good])).toBe('cut_off');
  });
  it('an answer that was cut off is refused; the last whole one is taken', async () => {
    const many = (n, over) => Array.from({ length: n }, (_, i) => held({ ...print(`email:${i}`), ...over }));
    expect(await calls.own(answering(async () => many(MAX_OWN)))).toHaveLength(MAX_OWN);
    expect(await codeOf(calls.own(answering(async () => many(MAX_OWN + 1))))).toBe('cut_off');
    const rows = many(1); rows.length = MAX_ROWS + 1; rows.fill(rows[0]);
    expect(await codeOf(calls.others(answering(async () => rows)))).toBe('cut_off');
    expect(await codeOf(calls.neighbours(answering(async () => rows)))).toBe('cut_off');
  });
  it('fingerprints of a seller that is gone are no "not blocked"', async () => {
    await put('SLR1', ['email:1']); await put('SLR2', ['email:1']);
    sqlite.exec("DELETE FROM sellers WHERE seller_id = 'SLR2'");
    expect(await codeOf(store.othersSharing('SLR1', REAL))).toBe('seller_missing');
    expect((await groupOf({ sellerId: 'SLR1', ...REAL, neighbours: store.neighbours })).status).toBe('unavailable');
    await store.deleteFingerprints('SLR2');
    expect(await store.othersSharing('SLR1', REAL)).toEqual([]);
  });
});
