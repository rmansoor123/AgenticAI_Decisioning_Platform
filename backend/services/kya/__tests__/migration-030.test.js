// backend/services/kya/__tests__/migration-030.test.js — plan K1 Task 1 (R9): idempotent DDL mirrored in init-postgres.sql,
// registered after 029, id map, SQLite twin, table-specific missing-table detection.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES, INDEXES } from '../../../shared/common/migrations/030-kya-identity.js';
import { KYA_TABLES, isMissingKyaTable } from '../tables.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const missing = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });

describe('migration 030', () => {
  it('the Postgres file and the init-postgres block hold the same idempotent DDL for all seven tables and every index', () => {
    const pg = read('../../../shared/common/migrations/030-kya-identity.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const [t, pk] of Object.entries(TABLES)) {
      const create = `CREATE TABLE IF NOT EXISTS ${t} (\n    ${pk} TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',`;
      expect(pg).toContain(create); expect(init).toContain(create);
    }
    for (const [t, s, fs] of INDEXES) {
      const idx = `CREATE INDEX IF NOT EXISTS idx_${t}_${s} ON ${t} (${fs.map(f => `(data->>'${f}')`).join(', ')});`;
      expect(pg, idx).toContain(idx); expect(init, idx).toContain(idx);
    }
    expect(pg).not.toMatch(/\b(DROP|ALTER|DELETE|TRUNCATE)\b/i);
    expect(INDEXES.filter(([, s]) => s === 'run').map(([t]) => t).sort()).toEqual(Object.keys(TABLES).sort());   // cleanup by runId is indexed everywhere
  });
  it('is registered after 029 and the id map knows every table', () => {
    const idx = read('../../../shared/common/migrations/index.js');
    expect(idx).toMatch(/import kyaIdentity from '\.\/030-kya-identity\.js'/);
    expect(idx).toMatch(/\{ version: '029', name: 'payments-intelligence', migration: paymentsIntelligence \},\n\s+\{ version: '030', name: 'kya-identity', migration: kyaIdentity \}/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(TABLES)) expect(db).toContain(`${t}: '${pk}'`);
    expect(KYA_TABLES).toEqual(TABLES);
  });
  it('the SQLite twin creates and drops every table and index', () => {
    const run = [];
    migration.up({ exec: (s) => run.push(s) });
    migration.down({ exec: (s) => run.push(s) });
    const text = run.join('\n');
    for (const t of Object.keys(TABLES)) { expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${t}`); expect(text).toContain(`DROP TABLE IF EXISTS ${t}`); }
    expect(run.filter(s => s.startsWith('CREATE INDEX')).length).toBe(INDEXES.length);
  });
  it('missing-table detection names only kya_ tables', () => {
    for (const t of Object.keys(TABLES)) expect(isMissingKyaTable(missing(t)), t).toBe(true);
    expect(isMissingKyaTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingKyaTable(new Error('no such table: kya_mandates'))).toBe(true);
    expect(isMissingKyaTable(missing('pay_checkouts'))).toBe(false);
    expect(isMissingKyaTable(Object.assign(new Error('column x does not exist'), { code: '42703' }))).toBe(false);
    expect(isMissingKyaTable(new Error('connection refused'))).toBe(false);
  });
});
