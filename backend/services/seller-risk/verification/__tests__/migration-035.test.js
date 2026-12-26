// seller verification Task 2: migration 035 — one table and its indexes, idempotent, mirrored in init-postgres.sql, nothing else touched.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import Database from 'better-sqlite3';
import migration, { TABLE, COLUMNS, INDEXES } from '../../../../shared/common/migrations/035-seller-verifications.js';

const read = (name) => readFileSync(new URL(`../../../../shared/common/${name}`, import.meta.url), 'utf8');
const names = (sql, re) => [...sql.matchAll(re)].map(m => m[1]);

describe('migration 035', () => {
  const pg = read('migrations/035-seller-verifications.pg.sql');

  it('the Postgres file holds the table and its indexes, and changes nothing that exists', () => {
    expect(names(pg, /CREATE TABLE IF NOT EXISTS (\w+)/g)).toEqual([TABLE]);
    expect(names(pg, /^ {4}([a-z_]+) (?:TEXT|TIMESTAMPTZ|BOOLEAN|INTEGER|JSONB)(?: NOT NULL| PRIMARY KEY)?,?$/gm)).toEqual(COLUMNS);
    expect(names(pg, /^(CREATE (?:UNIQUE )?INDEX .+);$/gm)).toEqual(INDEXES);
    expect(pg).not.toMatch(/\b(DROP|ALTER|DELETE|TRUNCATE|UPDATE|INSERT|REFERENCES)\b/i);
    expect(pg).not.toMatch(/CREATE (TABLE|(UNIQUE )?INDEX) (?!IF NOT EXISTS)/);
  });
  it('init-postgres.sql holds the same statements, after the 034 block', () => {
    const init = read('init-postgres.sql'), body = pg.slice(pg.indexOf('CREATE TABLE')).trim();
    expect(init).toContain(body);
    expect(init.indexOf(body)).toBeGreaterThan(init.indexOf('idx_seller_fingerprints_value'));
  });
  it('is registered after 034', () => {
    expect(read('migrations/index.js')).toMatch(/\{ version: '034', name: 'seller-fingerprints', migration: sellerFingerprints \},\n\s+\{ version: '035', name: 'seller-verifications', migration: sellerVerifications \}/);
  });
  it('run twice it changes nothing; down takes away only what it made', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE sellers (seller_id TEXT PRIMARY KEY, data TEXT)');
      const schema = () => db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
      const before = schema();
      migration.up(db);
      const made = schema();
      expect(db.prepare(`PRAGMA table_info(${TABLE})`).all().map(c => c.name)).toEqual(COLUMNS);
      migration.up(db);
      expect(schema()).toEqual(made);
      migration.down(db);
      expect(schema()).toEqual(before);
    } finally { db.close(); }
  });
});
