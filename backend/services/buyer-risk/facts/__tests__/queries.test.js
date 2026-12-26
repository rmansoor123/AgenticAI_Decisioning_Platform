import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import Database from 'better-sqlite3';
import migration, { INDEXES } from '../../../../shared/common/migrations/037-buyer-facts-indexes.js';
import { QUERIES, createSources } from '../sources.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const COMMON = '../../../../shared/common/';
const pg = read(`${COMMON}migrations/037-buyer-facts-indexes.pg.sql`);
const init = read(`${COMMON}init-postgres.sql`);

describe('queries of the facts', () => {
  it('each is by key, limited, and has an index on that key', () => {
    for (const [name, q] of Object.entries(QUERIES)) {
      if (!q.key) { expect(q.index, name).toBe(`${q.table}_pkey`); continue; }
      expect(q.limit, name).toBeGreaterThan(0);
      const line = `${init}\n${pg}`.split('\n').find(l => l.includes(` ${q.index} ON ${q.table} (`));
      expect(line, name).toContain(`((data->>'${q.key}')`);
    }
  });
  it('values are parameters', async () => {
    const seen = [];
    const evil = "x' OR '1'='1";
    const sources = createSources({ db: { query: async (...a) => { seen.push(a); return []; }, getById: async (...a) => { seen.push(a); return null; } }, now: Date.now, isPostgres: () => true });
    for (const [name, q] of Object.entries(QUERIES)) await sources.read(name, q.many ? [evil, 'y'] : evil);
    expect(seen).toHaveLength(Object.keys(QUERIES).length);
    for (const [, where, params, limit] of seen) {
      expect(where).not.toContain('OR');
      if (limit !== undefined) { expect(params).toContain(evil); expect(where).toMatch(/^data->>'\w+' (= \?|IN \(\?, \?\))$/); }
    }
  });
  it('the module writes nothing and names no table of labels', () => {
    const files = readdirSync(new URL('../', import.meta.url)).filter(f => f.endsWith('.js'));
    for (const f of files) expect(read(`../${f}`), f).not.toMatch(/ground_truth|\.(insert|update|delete|run|raw|getAll)\(/);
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
