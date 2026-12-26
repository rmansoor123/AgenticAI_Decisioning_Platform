// Buyer risk B1, point 13: migration 036 makes buyer_checks and leaves an existing one alone.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import Database from 'better-sqlite3';
import migration, { TABLE } from '../../../shared/common/migrations/036-buyer-checks.js';

const read = (name) => readFileSync(new URL(`../../../shared/common/${name}`, import.meta.url), 'utf8');

describe('migration 036', () => {
  it('the Postgres file makes the one table with the key of the service, stands in init-postgres.sql and is registered after 035', () => {
    const pg = read('migrations/036-buyer-checks.pg.sql');
    const body = pg.slice(pg.indexOf('CREATE TABLE')).trim();
    expect(body).toMatch(/^CREATE TABLE IF NOT EXISTS buyer_checks \(\n {4}check_id TEXT PRIMARY KEY,\n {4}data JSONB NOT NULL[^;]*;$/);
    expect(read('init-postgres.sql')).toContain(body);
    expect(read('migrations/index.js')).toMatch(/version: '035'[^\n]*\},\n\s+\{ version: '036', name: 'buyer-checks', migration: buyerChecks \}/);
  });

  it('run on an existing table it keeps the rows', () => {
    const db = new Database(':memory:');
    try {
      migration.up(db);
      db.prepare(`INSERT INTO ${TABLE} (check_id, data) VALUES ('B1', '{}')`).run();
      migration.up(db);
      expect(db.prepare(`SELECT check_id FROM ${TABLE}`).all()).toEqual([{ check_id: 'B1' }]);
      migration.down(db);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
    } finally { db.close(); }
  });
});
