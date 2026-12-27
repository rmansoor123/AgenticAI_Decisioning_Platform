// buyer risk B3a: migration 038, one table and one index, idempotent, nothing else touched. Its registration is done at the merge.
import { it, expect } from 'vitest';
import { readFileSync } from 'fs';
import Database from 'better-sqlite3';
import migration, { TABLE, COLUMNS, KEY, INDEX } from '../../../../shared/common/migrations/038-buyer-fingerprints.js';

const pg = readFileSync(new URL('../../../../shared/common/migrations/038-buyer-fingerprints.pg.sql', import.meta.url), 'utf8');
const names = (re) => [...pg.matchAll(re)].map(m => m[1]);

it('the Postgres file has the same table and index, and changes nothing that exists', () => {
  expect(names(/CREATE TABLE IF NOT EXISTS (\w+)/g)).toEqual([TABLE]);
  expect(names(/^ {4}([a-z_]+) (?:TEXT|TIMESTAMPTZ|BOOLEAN|INTEGER)(?: NOT NULL)?(?: DEFAULT '')?,$/gm)).toEqual(COLUMNS);
  expect(pg).toContain(`PRIMARY KEY (${KEY.join(', ')})`);
  expect(names(/CREATE INDEX IF NOT EXISTS (.+);/g)).toEqual([`${INDEX.name} ON ${TABLE} (${INDEX.fields.join(', ')})`]);
  expect(pg).not.toMatch(/\b(DROP|DELETE|TRUNCATE|UPDATE|INSERT|REFERENCES)\b/i);
  expect(names(/(ALTER .+);/g)).toEqual([`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS unreadable TEXT NOT NULL DEFAULT ''`]);
});

it('run twice it keeps the rows; down takes away only what it made', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE transactions (transaction_id TEXT PRIMARY KEY, data TEXT)');
    const schema = () => db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
    const before = schema();
    migration.up(db);
    expect(db.prepare(`PRAGMA table_info(${TABLE})`).all().map(c => c.name)).toEqual(COLUMNS);
    db.prepare(`INSERT INTO ${TABLE} VALUES ('B', 'transactions', 'device', 'x', 'k', 1, 't', 't', 't', 0, '')`).run();
    const made = schema();
    migration.up(db);
    expect(schema()).toEqual(made);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).get()).toEqual({ n: 1 });
    migration.down(db);
    migration.down(db);
    expect(schema()).toEqual(before);
  } finally { db.close(); }
});

it('a table in its first form, without `unreadable`, gets the column and keeps its rows', () => {
  const db = new Database(':memory:');
  try {
    const old = COLUMNS.filter(c => c !== 'unreadable');
    db.exec(`CREATE TABLE ${TABLE} (${old.map(c => `${c} TEXT`).join(', ')}, PRIMARY KEY (${KEY.join(', ')}))`);
    db.prepare(`INSERT INTO ${TABLE} VALUES (${old.map(() => "'x'").join(', ')})`).run();
    migration.up(db);
    migration.up(db);
    expect(db.prepare(`SELECT * FROM ${TABLE}`).all()).toEqual([{ ...Object.fromEntries(old.map(c => [c, 'x'])), unreadable: '' }]);
  } finally { db.close(); }
});
