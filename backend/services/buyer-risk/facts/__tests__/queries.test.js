import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import Database from 'better-sqlite3';
import migration, { INDEXES } from '../../../../shared/common/migrations/037-buyer-facts-indexes.js';
import { QUERIES, MAX_OPEN, TIMEOUT_MS, createSources, openReads } from '../sources.js';
import { buyerFacts, returnFacts } from '../index.js';
import { fakeDb, deps } from './helpers/fake-db.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const COMMON = '../../../../shared/common/';
const pg = read(`${COMMON}migrations/037-buyer-facts-indexes.pg.sql`);
const init = read(`${COMMON}init-postgres.sql`);

describe('queries of the facts', () => {
  it('each is by key, limited, and has an index on that key', () => {
    for (const [name, q] of Object.entries(QUERIES)) {
      expect(q.limit, name).toBeGreaterThan(0);
      if (!q.key) { expect(q.index, name).toBe(`${q.table}_pkey`); continue; }
      const line = `${init}\n${pg}`.split('\n').find(l => l.includes(` ${q.index} ON ${q.table} (`));
      expect(line, name).toContain(`((data->>'${q.key}')`);
    }
  });
  it('the limits are these, so that a change is seen', () => {
    expect(Object.fromEntries(Object.entries(QUERIES).map(([name, q]) => [name, q.limit]))).toEqual({
      transactions: 50, transactionsOfOrder: 50, transactionsAbout: 50, transactionsOfBuyer: 500, shipmentsOfOrder: 50, shipmentsOfTransaction: 50, returnsOfOrder: 50, returnsOfTransaction: 50, returnsOfBuyer: 500, checkoutsOfBuyer: 200, disputesOfCheckouts: 1000, lossesOfCheckouts: 1000,
    });
  });
  it('without a word about the database nothing is asked unless it is Postgres', async () => {
    const answer = await createSources({ db: { query: async () => [] }, now: Date.now }).read('returnsOfBuyer', 'B');   // the tests run on SQLite
    expect(answer).toMatchObject({ ok: false, reason: 'not_postgres' });
  });
  it('a row without readable fields is a failure', async () => {
    const answer = await createSources({ db: { query: async () => [{ transaction_id: 'T', data: null }] }, now: Date.now, isPostgres: () => true }).read('transactions', ['T']);
    expect(answer).toMatchObject({ ok: false, reason: 'source_failed' });
  });
  it('values are parameters', async () => {
    const seen = [];
    const evil = "x' OR '1'='1";
    const sources = createSources({ db: { query: async (...a) => { seen.push(a); return []; } }, now: Date.now, isPostgres: () => true });
    for (const [name, q] of Object.entries(QUERIES)) await sources.read(name, q.many ? [evil, 'y'] : evil);
    expect(seen).toHaveLength(Object.keys(QUERIES).length);
    for (const [, where, params, limit] of seen) {
      expect(where).not.toContain('OR');
      expect(limit).toBeGreaterThan(1);
      expect(params).toContain(evil);
      expect(where).toMatch(/^(data->>'\w+'|transaction_id) (= \?|IN \(\?, \?\))$/);
    }
  });
  it('the module writes nothing and names no table of labels', () => {
    const files = readdirSync(new URL('../', import.meta.url)).filter(f => f.endsWith('.js'));
    for (const f of files) expect(read(`../${f}`), f).not.toMatch(/ground_truth|\.(insert|update|delete|run|raw|getAll)\(/);
  });
});

describe('time limit and connections', () => {
  afterEach(() => { vi.useRealTimers(); });
  const hanging = () => { const ends = []; return { ends, query: () => new Promise((resolve, reject) => { ends.push({ resolve, reject }); }) }; };
  const settle = () => new Promise(resolve => { setImmediate(resolve); });

  it('gives up after two seconds when nothing else is said', async () => {
    vi.useFakeTimers();
    expect(TIMEOUT_MS).toBe(2000);
    const db = hanging();
    let answer = null;
    const asked = createSources({ db, now: Date.now, isPostgres: () => true }).read('returnsOfBuyer', 'B').then((a) => { answer = a; });
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(answer).toBe(null);
    await vi.advanceTimersByTimeAsync(1);
    await asked;
    expect(answer).toMatchObject({ ok: false, reason: 'source_timeout' });
    db.ends[0].resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(openReads()).toBe(0);
  });

  it('a query that was given up counts until it ends; beyond the limit nothing is asked', async () => {
    const db = hanging();
    const read = () => createSources({ db, now: Date.now, isPostgres: () => true, timeoutMs: 5 }).read('returnsOfBuyer', 'B');
    expect(MAX_OPEN).toBeLessThanOrEqual(10);   // the pool has 20 for the whole platform
    const first = await Promise.all(Array.from({ length: MAX_OPEN }, read));
    expect(first.every(r => r.reason === 'source_timeout')).toBe(true);
    expect(openReads()).toBe(MAX_OPEN);
    expect(await read()).toMatchObject({ ok: false, answer: 'unavailable', reason: 'busy' });
    expect(db.ends).toHaveLength(MAX_OPEN);
    db.ends[0].reject(new Error('cancelled'));
    db.ends[1].resolve([]);
    await settle();
    expect(openReads()).toBe(MAX_OPEN - 2);
    expect((await read()).reason).toBe('source_timeout');
    db.ends.forEach(e => e.resolve([]));
    await settle();
    expect(openReads()).toBe(0);
  });

  it('one buyer and one return at a time fit in the limit', async () => {
    const db = fakeDb();
    db.put('pay_checkouts', 'C1', { checkoutId: 'C1', buyerId: 'B1' });
    const both = await Promise.all([buyerFacts({ buyerId: 'B1' }, deps(db)), returnFacts({ orderId: 'O1', transactionId: 'T1' }, deps(db))]);
    expect(both.flatMap(r => r.facts).filter(f => f.reason === 'busy')).toEqual([]);
    expect(openReads()).toBe(0);
  });
});

describe('migration 037', () => {
  it('makes only the missing indexes, the same ones in both files, and can be run twice', () => {
    const own = [...pg.matchAll(/^CREATE INDEX IF NOT EXISTS (\w+) ON (\w+) \((.+)\);$/gm)];
    expect(own.map(m => [m[1], m[2]])).toEqual(INDEXES.map(([name, table]) => [name, table]));
    expect(own.map(m => [...m[3].matchAll(/data->>'(\w+)'/g)].map(k => k[1]))).toEqual(INDEXES.map(([, , key]) => [key]));
    expect(own.map(m => m[3].includes('created_at DESC'))).toEqual(INDEXES.map(([, , , newest]) => newest === true));
    expect(pg.replace(/^--.*$/gm, '').split(';').filter(s => s.trim()).length).toBe(own.length);
    for (const [name] of INDEXES) expect(Object.values(QUERIES).some(q => q.index === name), name).toBe(true);
    const db = new Database(':memory:');
    for (const t of ['transactions', 'shipments', 'returns']) db.exec(`CREATE TABLE ${t} (id TEXT PRIMARY KEY, data TEXT, created_at TEXT)`);
    const names = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'").all().length;
    migration.up(db); migration.up(db);
    expect(names()).toBe(INDEXES.length);
    migration.down(db);
    expect(names()).toBe(0);
    db.close();
  });
});
