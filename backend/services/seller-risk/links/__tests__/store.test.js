// seller plan S2 Task 2: the store. The statements run on an in-memory SQLite with the table of the migration, through an adapter that
// answers as Postgres does (booleans, parsed jsonb, GREATEST and LEAST). ONLY REAL POSTGRES CAN SHOW, and the controller's script checks:
// the types it infers for the parameters, timestamptz, jsonb, the row count of the conditional upsert, code 42P01, the use of the index.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { createRng } from '../../../ato/simulator/rng.js';
import migration from '../../../../shared/common/migrations/034-seller-fingerprints.js';
import { createLinkStore, MAX_OWN, MAX_SAVED } from '../store.js';
import { linksOf, blockedLinkOf, groupPartialOf } from '../rules.js';
import { groupOf } from '../groups.js';

const T1 = '2026-12-01T00:00:00.000Z', T2 = '2026-12-02T00:00:00.000Z', T3 = '2026-12-03T00:00:00.000Z', T4 = '2026-12-04T00:00:00.000Z';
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
  const back = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, ['simulated', 'is_current'].includes(k) ? v === 1 : ['data', 'blocked_before'].includes(k) && v !== null ? JSON.parse(v) : v]));
  db = {
    raw: async (sql, params) => sqlite.prepare(sql.replace('OFFSET 0', 'LIMIT -1 OFFSET 0')).all(...bind(sql, params)).map(back),
    run: async (sql, params) => ({ changes: sqlite.prepare(sql).run(...bind(sql, params)).changes }),
  };
  store = createLinkStore({ db, isPostgres: () => true });
});
afterEach(() => {
  for (const { sql, params } of asked) {
    expect(sql.split('?').length - 1).toBe(params.length);
    if (/^(SELECT|WITH)/.test(sql)) expect(sql).toMatch(/LIMIT \?$/);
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
  const { own } = await store.ownOf(id);
  const { counts } = await store.countsOf(own, { simulated, sellerId: id });
  return linksOf({ sellerId: id, simulated, own, counts, others: (await store.othersSharing(id, { simulated, own, counts })).others });
}
/** othersSharing with everything it needs. */
async function sharing(id, options = REAL) {
  const { own } = await store.ownOf(id);
  const { counts } = await store.countsOf(own, { ...options, sellerId: id });
  return store.othersSharing(id, { ...options, own, counts });
}
const current = async (id) => (await store.ownOf(id)).own.map(p => p.current);
const gone = (id) => sqlite.prepare('DELETE FROM sellers WHERE seller_id = ?').run(id);

describe('saveFingerprints', () => {
  it('keeps the first time, moves the last one and deletes nothing', async () => {
    expect(await put('SLR1', ['email:1', 'phone:1'])).toEqual({ saved: 2 });
    expect(await put('SLR1', ['email:1', 'phone:2'], { at: T2 })).toEqual({ saved: 2 });
    expect(stored().map(r => [r.kind, r.fingerprint, r.first_seen_at, r.last_seen_at])).toEqual([
      ['email', print('email:1').fingerprint, T1, T2], ['phone', print('phone:1').fingerprint, T1, T1], ['phone', print('phone:2').fingerprint, T2, T2],
    ]);
    expect(await current('SLR1')).toEqual([true, false, true]);
  });
  it('a save that arrives late does not make old details current', async () => {
    await put('SLR1', ['email:2'], { at: T2 });
    await put('SLR1', ['email:1', 'email:2'], { at: T1 });
    expect(stored().map(r => [r.first_seen_at, r.last_seen_at])).toEqual([[T1, T1], [T1, T2]]);
    expect(await current('SLR1')).toEqual([false, true]);
  });
  it('writes a repeated value once', async () => {
    expect(await put('SLR1', ['email:1', 'email:1'])).toEqual({ saved: 1 });
  });
  it('current is judged by the saves of the seller itself, not of others', async () => {
    await put('SLR1', ['email:1']); await put('SLR2', ['email:1'], { at: T3 });
    expect(await current('SLR1')).toEqual([true]);
    expect((await linksFor('SLR2')).links.concat((await linksFor('SLR1')).links).map(l => l.current)).toEqual([true, true]);
    expect((await store.neighbours(['SLR1', 'SLR2'])).links.map(l => l.current)).toEqual([true, true]);
  });
  it('an empty list ends all details; they still link, and a newer save starts again', async () => {
    await put('SLR1', ['email:1', 'taxId:1']); await put('SLR2', ['taxId:1']);
    expect(await put('SLR1', [], { at: T2 })).toEqual({ saved: 0, ended: 2 });
    expect(await current('SLR1')).toEqual([false, false]);
    expect((await linksFor('SLR2')).links).toMatchObject([{ sellerId: 'SLR1', strength: 'strong', current: false }]);
    expect(await put('SLR1', [], { at: T3 })).toEqual({ saved: 0, ended: 2 });
    expect(stored().filter(r => r.seller_id === 'SLR1').map(r => r.ended_at)).toEqual([T3, T3]);
    await put('SLR1', ['taxId:1'], { at: T4 });
    expect(stored().filter(r => r.seller_id === 'SLR1').map(r => [r.kind, r.ended_at])).toEqual([['email', T3], ['taxId', null]]);
    expect(await current('SLR1')).toEqual([false, true]);
    expect(await current('SLR2')).toEqual([true]);
  });
  it('saves that arrive in another order than they were made end the same way', async () => {
    const saves = [[['email:1', 'phone:1'], T1], [[], T2], [['email:1', 'taxId:1'], T3]];
    const after = async (order) => { sqlite.exec('DELETE FROM seller_fingerprints'); for (const [texts, at] of order) await put('SLR1', texts, { at }); return current('SLR1'); };
    for (const [a, b, c] of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) expect(await after([saves[a], saves[b], saves[c]])).toEqual([true, false, true]);
    // the late one is older than the end, also with a value that was not there before
    expect(await after([[['email:1'], T1], [[], T3], [['email:1', 'phone:1'], T2]])).toEqual([false, false]);
  });
  it('an empty list that arrives late does not end what was seen after it', async () => {
    await put('SLR1', ['email:1']); await put('SLR1', ['phone:1'], { at: T3 });
    expect(await put('SLR1', [], { at: T2 })).toEqual({ saved: 0, ended: 1 });
    expect(stored().map(r => [r.kind, r.ended_at])).toEqual([['email', T2], ['phone', null]]);
  });
  it('of several ends the latest counts, in whatever order they and a late save arrive', async () => {
    const saves = { save: [['email:1'], T1], end2: [[], T2], end4: [[], T4], late: [['email:1'], T3] };
    for (const order of [['save', 'end2', 'end4', 'late'], ['save', 'end4', 'end2', 'late'], ['save', 'end2', 'late', 'end4'], ['late', 'end4', 'save', 'end2']]) {
      sqlite.exec('DELETE FROM seller_fingerprints');
      for (const name of order) await put('SLR1', saves[name][0], { at: saves[name][1] });
      expect([order, await current('SLR1'), stored()[0].ended_at]).toEqual([order, [false], T4]);
    }
  });
  it('an empty list ends the details of its own world only', async () => {
    await put('SLR1', ['email:1']);
    await put('SLR1', ['email:1'], { at: T3 });
    expect(await put('SLR1', [], { at: T2, simulated: true })).toEqual({ saved: 0, ended: 0 });
    expect(await current('SLR1')).toEqual([true]);
  });
  it('a missing key is not an empty list', async () => {
    await put('SLR1', ['email:1']);
    expect(await codeOf(store.saveFingerprints('SLR1', null, { ...REAL, at: T2 }))).toBe('key_missing');
    expect(await current('SLR1')).toEqual([true]);
  });
  it('when the mark simulated of a seller was changed, all its details go to the other world with the next save', async () => {
    await put('SLR1', ['email:1', 'taxId:1']); await put('SLR2', ['email:1']);
    expect(await put('SLR1', ['email:1', 'phone:1'], { simulated: true, at: T2 })).toEqual({ saved: 2 });
    expect(stored().map(r => [r.seller_id, r.kind, r.simulated])).toEqual([['SLR1', 'email', 1], ['SLR1', 'phone', 1], ['SLR1', 'taxId', 1], ['SLR2', 'email', 0]]);
    expect(await current('SLR1')).toEqual([true, true, false]);
    // a late save from before the change does not bring it back
    expect(await codeOf(put('SLR1', ['email:1'], { at: T1 }))).toBe('not_saved');
    expect(await put('SLR1', [], { at: T3 })).toEqual({ saved: 0, ended: 3 });
  });
  it('rows of both worlds, from an older save that came late, are no answer', async () => {
    await put('SLR1', ['email:1'], { simulated: true, at: T2 });
    expect(await codeOf(put('SLR1', ['email:1'], { at: T1 }))).toBe('not_saved');
    expect(stored()).toMatchObject([{ simulated: 1, last_seen_at: T2 }]);
    expect(await codeOf(put('SLR1', ['phone:1'], { at: T1 }))).toBe('no error');
    expect(await codeOf(store.ownOf('SLR1'))).toBe('mixed_worlds');
    expect(await codeOf(store.neighbours(['SLR1']))).toBe('mixed_worlds');
  });
  it('refuses a readable value, an unknown kind, too many, and missing options', async () => {
    const good = prints('email:1');
    for (const list of [undefined, [{ kind: 'email', fingerprint: 'a@b.example' }], [{ kind: 'country', fingerprint: good[0].fingerprint }], new Array(1), Array.from({ length: MAX_SAVED + 1 }, (_, i) => print(`email:${i}`))]) {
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
    const { own } = await store.ownOf('SLR1');
    expect((await store.countsOf(own, { ...REAL, sellerId: 'SLR1' })).counts).toEqual([{ ...print('email:1'), count: 2 }, { ...print('phone:1'), count: 1 }]);
    expect((await sharing('SLR1')).others.map(o => o.sellerId)).toEqual(['SLR2']);
    expect(await codeOf(sharing('SLR1', { simulated: true }))).toBe('not_the_query');
    expect(await codeOf(store.othersSharing('SLR1', { simulated: true, own, counts: [] }))).toBe('mixed_worlds');
  });
  it('read the block status by the rule of the onboarding, now or before', async () => {
    await put('SLR1', ['taxId:1']);
    await put('SLR2', ['taxId:1'], { status: 'BLOCKED' }); await put('SLR3', ['taxId:1'], { blockedBefore: true });
    await put('SLR4', ['taxId:1'], { blockedBefore: false }); await put('SLR5', ['taxId:1'], { blockedBefore: 'true' }); await put('SLR6', ['taxId:1'], { status: null });
    expect((await sharing('SLR1')).others.map(o => [o.sellerId, o.blocked])).toEqual([['SLR2', true], ['SLR3', true], ['SLR4', false], ['SLR5', false], ['SLR6', false]]);
  });
  it('load no row of a crowd value, but every value of a seller below the limit', async () => {
    for (let i = 0; i < 12; i++) await put(`SLR${i}`, ['bankAccount:1', ...(i < 6 ? ['ip:1'] : []), ...(i < 2 ? ['email:1', 'phone:1'] : [])]);
    const load = async (id) => { asked.length = 0; const r = await linksFor(id); return [r, asked.find(a => a.sql.includes('AS blocked_before'))]; };
    const [r, statement] = await load('SLR0');
    expect(r.crowds).toEqual([{ kind: 'bankAccount', count: 12, reason: null }, { kind: 'ip', count: 6, reason: null }]);
    expect(r.links).toMatchObject([{ sellerId: 'SLR1', strength: 'strong', kinds: ['email', 'phone'] }]);
    expect(statement.params.filter(p => ['bankAccount', 'ip', 'email', 'phone'].includes(p))).toEqual(['email', 'phone']);
    expect(await load('SLR11')).toEqual([{ links: [], crowds: [{ kind: 'bankAccount', count: 12, reason: null }] }, undefined]);
  });
  it('own and counts are needed whole', async () => {
    await put('SLR1', ['email:1']); await put('SLR2', ['email:1']);
    const { own } = await store.ownOf('SLR1');
    const { counts } = await store.countsOf(own, { ...REAL, sellerId: 'SLR1' });
    expect((await store.othersSharing('SLR1', { ...REAL, own, counts })).others).toHaveLength(1);
    for (const options of [REAL, { ...REAL, own }, { ...REAL, counts }, { ...REAL, own, counts: [] }, { own, counts }]) expect(await codeOf(store.othersSharing('SLR1', options))).toBe('input_invalid');
  });
  it('say for strong kinds whether another seller with the value is blocked, by the rule of the onboarding', async () => {
    const cases = [[{ status: 'BLOCKED' }, true], [{ blockedBefore: true }, true], [{}, false], [{ status: null }, false], [{ blockedBefore: false }, false], [{ blockedBefore: 'true' }, false], [{ blockedBefore: 1 }, false], [{ status: 'blocked' }, false]];
    await put('SLR1', ['taxId:1', 'email:1'], { status: 'BLOCKED' });
    for (const [data, blocked] of cases) {
      await put('SLR2', ['taxId:1', 'email:1'], data);
      expect((await store.countsOf((await store.ownOf('SLR1')).own, { ...REAL, sellerId: 'SLR1' })).counts).toEqual([{ ...print('email:1'), count: 2 }, { ...print('taxId:1'), count: 2, blocked }]);
      expect((await sharing('SLR1')).others[0].blocked).toBe(blocked);
    }
    await put('SLR3', ['taxId:1'], { status: 'BLOCKED', simulated: true });
    expect((await store.countsOf(prints('taxId:1'), { ...REAL, sellerId: 'SLR1' })).counts[0].blocked).toBe(false);
  });
  it('ten junk sign-ups do not hide the blocked seller', async () => {
    await put('SLR1', ['taxId:1'], { status: 'BLOCKED' });
    for (let i = 2; i <= 12; i++) await put(`SLR${i}`, ['taxId:1']);
    const r = await linksFor('SLR2');
    expect(r).toEqual({ links: [], crowds: [{ kind: 'taxId', count: 12, reason: 'crowd_with_blocked' }] });
    const group = await groupOf({ sellerId: 'SLR2', ...REAL, neighbours: store.neighbours });
    expect([group.status, group.members, blockedLinkOf({ ...r, group, partial: false })]).toEqual(['done', [], 'near_blocked']);
    expect((await linksFor('SLR1')).crowds).toEqual([{ kind: 'taxId', count: 12, reason: null }]);
  });
  it('a value that is not stored has no count', async () => {
    expect(await codeOf(store.countsOf(prints('email:1'), { ...REAL, sellerId: 'SLR1' }))).toBe('not_the_query');
    expect(await store.countsOf([], { ...REAL, sellerId: 'SLR1' })).toEqual({ counts: [], missing: 0 });
    for (const options of [undefined, {}, REAL, { sellerId: 'SLR1' }]) expect(await codeOf(store.countsOf([], options))).toBe('input_invalid');
  });
  it('a seller without details has no others', async () => {
    seller('SLR1');
    expect(await store.ownOf('SLR1')).toEqual({ own: [], different: {}, partial: false, missing: 0 });
    expect(await sharing('SLR1')).toEqual({ others: [], missing: 0 });
  });
});

describe('currentOf and unreadSellers', () => {
  it('currentOf: what the last save stated', async () => {
    await put('SLR1', ['email:1', 'taxId:1']); await put('SLR1', ['taxId:2', 'email:1'], { at: T2 }); await put('SLR2', ['ip:1']); await put('SLR2', [], { at: T2 }); await put('SLR3', ['ip:1'], { simulated: true });
    const map = await store.currentOf(['SLR1', 'SLR2', 'SLR3', 'NONE']);
    expect([...map]).toEqual([['SLR1', prints('email:1', 'taxId:2').map(p => ({ ...p, simulated: false }))], ['SLR3', prints('ip:1').map(p => ({ ...p, simulated: true }))]]);
    expect(await store.currentOf([])).toEqual(new Map());
    for (const ids of [undefined, ['']]) expect(await codeOf(store.currentOf(ids))).toBe('input_invalid');
  });
  it('unreadSellers: of this world, with details, without a fingerprint or a finished assessment; up to a limit', async () => {
    const detail = { taxId: '918273645' }, done = { linkAssessment: { status: 'done' } };
    seller('A', detail); seller('B', { ...detail, simulated: true }); seller('C', { ...detail, ...done }); seller('D', { ...detail, linkAssessment: { status: 'unavailable' } });
    seller('E'); seller('F', { businessName: 'N/A' }); await put('G', ['taxId:1'], detail);
    expect(await store.unreadSellers(REAL)).toEqual({ count: 2, more: false });
    expect(await store.unreadSellers({ simulated: true })).toEqual({ count: 1, more: false });
    for (let i = 0; i < 98; i++) seller(`H${i}`, i < 48 ? detail : {});
    // A, D, E, F and 98 others are more than the 100 that are looked at
    expect(await store.unreadSellers(REAL)).toMatchObject({ more: true });
    expect(await codeOf(store.unreadSellers())).toBe('input_invalid');
    for (const rows of [undefined, [{}], [{ seller_id: 'A', data: '{}' }]]) expect(await codeOf(createLinkStore({ db: { raw: async () => rows }, isPostgres: () => true }).unreadSellers(REAL))).toBe('not_the_query');
  });
});

describe('details that were changed since', () => {
  it('still link a returning seller to the blocked one, and say so', async () => {
    await put('SLR1', ['taxId:1', 'email:1'], { status: 'BLOCKED' });
    await put('SLR1', ['taxId:9', 'email:1'], { status: 'BLOCKED', at: T2 });
    await put('SLR2', ['taxId:1'], { at: T3 });
    const { links } = await linksFor('SLR2');
    expect(links).toMatchObject([{ sellerId: 'SLR1', strength: 'strong', blocked: true, current: false }]);
    expect(await store.neighbours(['SLR2'])).toEqual({ links: [{ from: 'SLR2', ...links[0] }], missing: 0, partial: false });
    const group = await groupOf({ sellerId: 'SLR2', ...REAL, neighbours: store.neighbours });
    expect(group.members).toMatchObject([{ sellerId: 'SLR1', via: { current: false } }]);
    expect(blockedLinkOf({ links, group, crowds: [], partial: false })).toBe('linked_to_blocked');
  });
});

describe('neighbours', () => {
  it('two statements for many sellers, none for nobody', async () => {
    for (let i = 0; i < 60; i++) await put(`SLR${i}`, [`taxId:${Math.floor(i / 2)}`]);
    asked.length = 0;
    const { links } = await store.neighbours(Array.from({ length: 60 }, (_, i) => `SLR${i}`));
    expect([links.length, asked.length]).toEqual([60, 2]);
    for (const ids of [[], ['SLR-unknown']]) expect(await store.neighbours(ids)).toEqual({ links: [], missing: 0, partial: false });
    for (const ids of [undefined, [''], new Array(1), Array.from({ length: 201 }, (_, i) => `S${i}`)]) expect(await codeOf(store.neighbours(ids))).toBe('input_invalid');
  });

  it('asks for the sellers of no crowd value', async () => {
    for (let i = 0; i < 12; i++) await put(`SLR${i}`, ['bankAccount:1', ...(i < 2 ? ['taxId:1'] : [])]);
    asked.length = 0;
    expect((await store.neighbours(['SLR0', 'SLR5'])).links).toMatchObject([{ from: 'SLR0', sellerId: 'SLR1', kinds: ['taxId'] }]);
    expect(asked.find(q => q.sql.includes('AS blocked_before')).params.slice(1, -1)).toEqual(['taxId', print('taxId:1').fingerprint]);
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
        expect(sort((await store.neighbours(mine)).links)).toEqual(sort(mine.flatMap(id => single.get(id).map(l => ({ from: id, ...l })))));
      }
      const input = { sellerId: ids[0], simulated: worlds.get(ids[0]) };
      expect(await groupOf({ ...input, neighbours: store.neighbours })).toEqual(await groupOf({ ...input, neighbours: async (list) => ({ links: list.flatMap(from => single.get(from).map(l => ({ from, ...l }))), missing: 0, partial: false }) }));
      asked.length = 0;
    }
    for (const n of [links, crowds, old]) expect(n).toBeGreaterThan(50);
  });
});

describe('sellers that are gone', () => {
  it('are in no read, and are counted beside it', async () => {
    await put('SLR1', ['email:1', 'taxId:1']); await put('SLR2', ['email:1', 'taxId:1'], { status: 'BLOCKED' }); await put('SLR3', ['taxId:1']); await put('SLR4', ['taxId:1'], { simulated: true });
    gone('SLR2'); gone('SLR4');
    const { own } = await store.ownOf('SLR1');
    expect(await store.countsOf(own, { ...REAL, sellerId: 'SLR1' })).toEqual({ counts: [{ ...print('email:1'), count: 1 }, { ...print('taxId:1'), count: 2, blocked: false }], missing: 1 });
    const shared = await sharing('SLR1');
    expect([shared.others.map(o => o.sellerId), shared.missing]).toEqual([['SLR3'], 1]);
    const near = await store.neighbours(['SLR1', 'SLR3']);
    expect([near.links.map(l => [l.from, l.sellerId]), near.missing, near.partial]).toEqual([[['SLR1', 'SLR3'], ['SLR3', 'SLR1']], 1, false]);
    expect(await groupOf({ sellerId: 'SLR1', ...REAL, neighbours: store.neighbours })).toMatchObject({ status: 'done', members: [{ sellerId: 'SLR3' }], missing: 1 });
  });
  it('make no crowd, however many they are', async () => {
    const small = createLinkStore({ db, isPostgres: () => true, limits: { maxRows: 30 } });
    await put('SLR1', ['taxId:1']); await put('SLR2', ['taxId:1']);
    for (let i = 0; i < 40; i++) { await put(`GONE${i}`, ['taxId:1']); gone(`GONE${i}`); }
    expect(await linksFor('SLR1')).toMatchObject({ links: [{ sellerId: 'SLR2' }], crowds: [] });
    expect(await small.neighbours(['SLR1'])).toMatchObject({ links: [{ sellerId: 'SLR2' }], missing: 40 });
  });
  it('have no details of their own', async () => {
    await put('SLR1', ['taxId:1']); await put('SLR2', ['taxId:1']); gone('SLR1');
    expect(await store.ownOf('SLR1')).toEqual({ own: [], different: {}, partial: false, missing: 1 });
    expect(await store.neighbours(['SLR1'])).toEqual({ links: [], missing: 1, partial: false });
  });
});

describe('a seller with very many details', () => {
  /** Saves one value after the other; `day` 0 is the oldest. */
  const history = (id, texts, data = {}) => {
    seller(id, data);
    const insert = sqlite.prepare('INSERT INTO seller_fingerprints (seller_id, kind, fingerprint, first_seen_at, last_seen_at, simulated) VALUES (?, ?, ?, ?, ?, 0)');
    texts.forEach((text, day) => { const p = print(text), at = new Date(Date.UTC(2020, 0, 1 + day)).toISOString(); insert.run(id, p.kind, p.fingerprint, at, at); });
  };
  const edits = (n, from = 1000) => Array.from({ length: n }, (_, i) => `taxId:${from + i}`);

  it('20 or 900 changed tax ids are read whole, and their number is told', async () => {
    for (const n of [20, 900]) {
      history(`SLR${n}`, ['email:1', ...edits(n)]);
      expect(await store.ownOf(`SLR${n}`)).toMatchObject({ different: { email: 1, taxId: n }, partial: false, missing: 0 });
    }
  });
  it('up to the limit nothing is missing, one more is said', async () => {
    history('SLR1', edits(MAX_OWN));
    const whole = await store.ownOf('SLR1');
    expect([whole.own.length, whole.partial]).toEqual([MAX_OWN, false]);
    expect((await store.neighbours(['SLR1'])).partial).toBe(false);
    history('SLR2', edits(MAX_OWN + 1));
    const cut = await store.ownOf('SLR2');
    expect([cut.own.length, cut.partial, cut.different]).toEqual([MAX_OWN, true, { taxId: MAX_OWN + 1 }]);
    expect((await store.neighbours(['SLR2'])).partial).toBe(true);
  });
  it('the telling value of the start is not pushed out, and nothing found is no "no"', async () => {
    history('SLR1', ['taxId:1'], { status: 'BLOCKED' });
    history('SLR2', ['taxId:7', 'taxId:1', ...edits(MAX_OWN + 500)]);
    const group = await groupOf({ sellerId: 'SLR2', ...REAL, neighbours: store.neighbours });
    const { partial } = await store.ownOf('SLR2');
    expect(partial).toBe(true);
    expect(blockedLinkOf({ ...await linksFor('SLR2'), group, partial })).toBe('linked_to_blocked');
    gone('SLR1');
    const alone = await groupOf({ sellerId: 'SLR2', ...REAL, neighbours: store.neighbours });
    expect([alone.status, blockedLinkOf({ ...await linksFor('SLR2'), group: alone, partial })]).toEqual(['done', 'unavailable']);
  });
  it('reads the current ones, then strong kinds, of each kind the oldest and the newest', async () => {
    const small = createLinkStore({ db, isPostgres: () => true, limits: { maxOwn: 9 } });
    const texts = []; for (let i = 1; i <= 10; i++) texts.push(`ip:${i}`, `taxId:${i}`, `document:${i}`);
    history('SLR1', texts);
    // a detail of the middle is stated again: it is the current one
    await put('SLR1', ['ip:5'], { at: T3 });
    const { own, partial, different } = await small.ownOf('SLR1');
    const key = (p) => `${p.kind}${p.fingerprint}`;
    expect(own.map(key)).toEqual(prints('ip:5', 'taxId:1', 'taxId:2', 'taxId:9', 'taxId:10', 'document:1', 'document:2', 'document:9', 'document:10').map(key).sort());
    expect([partial, different]).toEqual([true, { taxId: 10, document: 10, ip: 10 }]);
  });
  it('one of them does not take the place of the others in a group', async () => {
    const small = createLinkStore({ db, isPostgres: () => true, limits: { maxRows: 12 } });
    history('SLR1', edits(50)); history('SLR2', ['taxId:1']); history('SLR3', ['taxId:1']);
    const r = await small.neighbours(['SLR1', 'SLR2', 'SLR3']);
    expect([r.links.map(l => l.from), r.partial]).toEqual([['SLR2', 'SLR3'], true]);
    expect((await small.neighbours(['SLR2', 'SLR3'])).partial).toBe(false);
  });
});

describe('junk sellers cannot spoil the answer for others', () => {
  /** n tax ids, each shared by junk sellers only, for many sellers at once; much faster than saving. */
  const junk = (id, n, from, extra = []) => {
    seller(id);
    const insert = sqlite.prepare('INSERT OR IGNORE INTO seller_fingerprints (seller_id, kind, fingerprint, first_seen_at, last_seen_at, simulated) VALUES (?, ?, ?, ?, ?, 0)');
    sqlite.transaction(() => { for (const p of [...Array.from({ length: n }, (_, i) => print(`taxId:${from + i}`)), ...prints(...extra)]) insert.run(id, p.kind, p.fingerprint, T1, T1); })();
  };
  async function answer(id, s = store) {
    const { partial } = await s.ownOf(id);
    const group = await groupOf({ sellerId: id, ...REAL, neighbours: s.neighbours });
    return [blockedLinkOf({ ...await linksFor(id), group, partial }), groupPartialOf(group), group];
  }
  it('(a) one who copies e-mail and phone and is linked to one with 1,002 details', async () => {
    await put('VICTIM', ['email:1', 'phone:1', 'taxId:1']);
    await put('JUNK1', ['email:1', 'phone:1', 'document:1']);
    junk('JUNK2', 1002, 1000, ['document:1']);
    const [found, groupPartial, group] = await answer('VICTIM');
    expect([found, groupPartial, steps(group)]).toEqual([null, true, { JUNK1: 1, JUNK2: 2 }]);
  });
  it('one with 1,002 details that is linked directly', async () => {
    await put('VICTIM', ['email:1', 'phone:1', 'taxId:1']);
    junk('JUNK1', 1002, 1000, ['email:1', 'phone:1']);
    expect((await answer('VICTIM')).slice(0, 2)).toEqual([null, true]);
    // and hides no blocked seller
    await put('SLR9', ['taxId:1'], { status: 'BLOCKED' });
    expect((await answer('VICTIM')).slice(0, 2)).toEqual(['linked_to_blocked', true]);
  });
  it('the first details of everybody are read before the second ones of anybody', async () => {
    for (let i = 0; i < 10; i++) await put(`A${i}`, ['taxId:1', 'taxId:2', 'taxId:3']);
    await put('SLR1', ['document:1']); await put('SLR2', ['document:1']);
    const small = createLinkStore({ db, isPostgres: () => true, limits: { maxRows: 20 } });
    const { links, partial } = await small.neighbours(['A0', 'SLR1']);
    expect([links.some(l => l.from === 'SLR1' && l.sellerId === 'SLR2'), partial]).toEqual([true, true]);
  });
  it('(b) 27 with 1,000 details each do not erase the blocked seller of the second step', async () => {
    await put('VICTIM', ['taxId:1']); await put('SLR2', ['taxId:1', 'document:2', 'document:11', 'document:12', 'document:13']);
    await put('SLR3', ['document:2'], { status: 'BLOCKED' });
    // nine for each of three documents of SLR2, each nine with a thousand values in common
    for (let i = 0; i < 27; i++) junk(`JUNK${String(i).padStart(2, '0')}`, 999, 1000 * (1 + Math.floor(i / 9)), [`document:${11 + Math.floor(i / 9)}`]);
    const [found, groupPartial, group] = await answer('VICTIM');
    expect([found, group.status, group.nearestBlocked, steps(group)]).toMatchObject(['near_blocked', 'done', 2, { SLR2: 1, SLR3: 2, JUNK00: 2, JUNK26: 2 }]);
    expect(groupPartial).toBe(true);
    // the step from the junk sellers on has more rows than may be read: it is read in part, the first details of everybody first
    const near = await store.neighbours(Object.keys(steps(group)));
    expect(near.partial).toBe(true);
    expect(near.links.some(l => l.from === 'SLR3' && l.sellerId === 'SLR2')).toBe(true);
  }, 20000);
});
const steps = (group) => Object.fromEntries(group.members.map(m => [m.sellerId, m.step]));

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

  const held = (over) => ({ seller_id: 'SLR1', ...print('email:1'), simulated: false, is_current: true, holders: 2, missing: 0, place: 1, known: 'SLR1', status: 'ACTIVE', blocked_before: null, ...over });
  it('refuses rows that were not asked for', async () => {
    for (const row of [held({ seller_id: 'SLR9' }), held({ fingerprint: 'readable' }), held({ simulated: null }), held({ is_current: 1 })]) expect(await codeOf(calls.own(answering(async () => [row])))).toBe('not_the_query');
    for (const row of [held(print('phone:1')), held({ simulated: true })]) expect(await codeOf(calls.others(answering(async () => [row])))).toBe('not_the_query');
    for (const column of ['status', 'blocked_before']) { const row = held(); delete row[column]; expect(await codeOf(calls.others(answering(async () => [row])))).toBe('not_the_query'); }
    for (const over of [{ holders: '2' }, { missing: '0' }, { place: null }, { known: undefined }, { known: 'SLR9' }]) expect(await codeOf(calls.neighbours(answering(async () => [held(over)])))).toBe('not_the_query');
    expect(await codeOf(calls.counts(answering(async () => [{ ...print('email:1'), sellers: '2' }])))).toBe('not_the_query');
  });
  it('the answers about blocked and about missing sellers must be whole', async () => {
    const answers = { counts: [{ ...print('taxId:1'), sellers: 12 }], blocked: [{ ...print('taxId:1'), blocked: 0 }], missing: [{ missing: 0 }] };
    const ask = (over) => codeOf(answering(async (sql) => ({ ...answers, ...over })[sql.includes('AS blocked') ? 'blocked' : sql.includes('AS missing') ? 'missing' : 'counts'])
      .countsOf(prints('taxId:1'), { ...REAL, sellerId: 'SLR1' }));
    expect(await ask({})).toBe('no error');
    for (const blocked of [[], null, [{ ...print('taxId:1'), blocked: null }], [{ ...print('taxId:2'), blocked: 0 }], answers.counts]) expect(await ask({ blocked })).toBe('not_the_query');
    expect(await ask({ blocked: [...answers.blocked, ...answers.blocked] })).toBe('cut_off');
    for (const missing of [[], null, [{}], [{ missing: '0' }]]) expect(await ask({ missing })).toBe('not_the_query');
  });
  it('real rows: an answer at the limit is taken, one row more is refused', async () => {
    for (const id of ['SLR1', 'SLR2', 'SLR3']) await put(id, ['taxId:1', 'email:1']);
    const { own } = await store.ownOf('SLR1');
    const { counts } = await store.countsOf(own, { ...REAL, sellerId: 'SLR1' });
    const upTo = (maxRows) => createLinkStore({ db, isPostgres: () => true, limits: { maxRows } });
    expect((await upTo(6).othersSharing('SLR1', { ...REAL, own, counts })).others).toHaveLength(2);
    expect(await codeOf(upTo(5).othersSharing('SLR1', { ...REAL, own, counts }))).toBe('cut_off');
    // a group is read as far as the limit goes, strong kinds first, and says so
    expect(await upTo(6).neighbours(['SLR1'])).toMatchObject({ links: [{ kinds: ['taxId', 'email'] }, { kinds: ['taxId', 'email'] }], partial: false });
    expect(await upTo(5).neighbours(['SLR1'])).toMatchObject({ links: [{ kinds: ['taxId'] }, { kinds: ['taxId'] }], partial: true });
  });
});
