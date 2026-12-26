// seller plan S2 Task 2: migration 034 — one table and one index, idempotent, mirrored in init-postgres.sql, nothing else touched.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import Database from 'better-sqlite3';
import migration, { TABLE, COLUMNS, KEY, INDEX } from '../../../../shared/common/migrations/034-seller-fingerprints.js';

const read = (name) => readFileSync(new URL(`../../../../shared/common/${name}`, import.meta.url), 'utf8');
const names = (sql, re) => [...sql.matchAll(re)].map(m => m[1]);

describe('migration 034', () => {
  const pg = read('migrations/034-seller-fingerprints.pg.sql');

  it('the Postgres file holds the table of the spec and its index, and changes nothing that exists', () => {
    expect(COLUMNS).toEqual(['seller_id', 'kind', 'fingerprint', 'first_seen_at', 'last_seen_at', 'ended_at', 'simulated']);
    expect(KEY).toEqual(['seller_id', 'kind', 'fingerprint']);
    expect(names(pg, /CREATE TABLE IF NOT EXISTS (\w+)/g)).toEqual([TABLE]);
    expect(names(pg, /^ {4}([a-z_]+) (?:TEXT|TIMESTAMPTZ|BOOLEAN)(?: NOT NULL)?,$/gm)).toEqual(COLUMNS);
    expect(names(pg, /^ {4}([a-z_]+) \w+,$/gm)).toEqual(['ended_at']);
    expect(pg).toContain(`PRIMARY KEY (${KEY.join(', ')})`);
    expect(names(pg, /CREATE INDEX IF NOT EXISTS (.+);/g)).toEqual([`${INDEX.name} ON ${TABLE} (${INDEX.fields.join(', ')})`]);
    expect(INDEX.fields).toEqual(['kind', 'fingerprint', 'simulated']);
    expect(pg).not.toMatch(/\b(DROP|ALTER|DELETE|TRUNCATE|UPDATE|INSERT|REFERENCES)\b/i);
    expect(pg).not.toMatch(/CREATE (TABLE|(UNIQUE )?INDEX) (?!IF NOT EXISTS)/);
  });

  it('init-postgres.sql holds the same statements, after the 033 block', () => {
    const init = read('init-postgres.sql');
    const body = pg.slice(pg.indexOf('CREATE TABLE')).trim();
    expect(init).toContain(body);
    expect(init.indexOf(body)).toBeGreaterThan(init.indexOf('idx_kya_liability_run'));
  });

  it('is registered after 033', () => {
    expect(read('migrations/index.js')).toMatch(/\{ version: '033', name: 'kya-liability', migration: kyaLiability \},\n\s+\{ version: '034', name: 'seller-fingerprints', migration: sellerFingerprints \}/);
  });

  it('run twice it changes nothing and keeps the rows; down takes away only what it made', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE sellers (seller_id TEXT PRIMARY KEY, data TEXT)');
      const schema = () => db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
      const before = schema();
      migration.up(db);
      const made = schema();
      expect(db.prepare(`PRAGMA table_info(${TABLE})`).all().map(c => [c.name, c.notnull])).toEqual(COLUMNS.map(c => [c, c === 'ended_at' ? 0 : 1]));
      expect(db.prepare(`PRAGMA index_info(${INDEX.name})`).all().map(c => c.name)).toEqual(INDEX.fields);
      const put = () => db.prepare(`INSERT INTO ${TABLE} VALUES ('S1', 'email', 'x', 't', 't', NULL, 0)`).run();
      put();
      migration.up(db);
      expect(schema()).toEqual(made);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).get()).toEqual({ n: 1 });
      expect(put).toThrow(/UNIQUE/);
      migration.down(db);
      expect(schema()).toEqual(before);
    } finally { db.close(); }
  });
});
