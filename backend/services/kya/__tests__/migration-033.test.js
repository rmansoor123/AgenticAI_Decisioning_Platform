// backend/services/kya/__tests__/migration-033.test.js — plan K4 Task 1: idempotent DDL mirrored in init-postgres.sql, a table map of
// its own (a missing 033 switches off liability only), the liability store, and indexes that fit the reads they are for.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import Database from 'better-sqlite3';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { findImports } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import migration, { TABLES, INDEXES, PAYMENTS_INDEXES } from '../../../shared/common/migrations/033-kya-liability.js';
import kyaIdentity, { TABLES as K1_TABLES } from '../../../shared/common/migrations/030-kya-identity.js';
import { KYA_TABLES, KYA_K2_TABLES, isMissingKyaTable, isMissingKyaK2Table } from '../tables.js';
import { KYA_K3_TABLES, isMissingK3Table } from '../k3-tables.js';
import { KYA_K4_TABLES, LIABILITY_STATUSES, isMissingKyaK4Table } from '../k4-tables.js';
import { createKyaStores, STORE_FIELDS, ID_FIELD } from '../stores.js';
import { publicCode, publicReason } from '../public-codes.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const missing = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });
const names = (sql, re) => [...sql.matchAll(re)].map(m => m[1]).sort();
const TABLE_RE = /CREATE TABLE IF NOT EXISTS (\w+)/g;
const INDEX_RE = /CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/g;
const field = (f) => (f === 'created_at' ? f : `(data->>'${f}')`);
const statement = ([t, s, fs, { unique = false, partial = false } = {}]) =>
  `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS idx_${t}_${s} ON ${t} (${fs.map(field).join(', ')})${partial ? ` WHERE ${field(fs[0])} IS NOT NULL` : ''};`;

describe('migration 033', () => {
  const pg = read('../../../shared/common/migrations/033-kya-liability.pg.sql');
  const jsRun = (step) => { const run = []; migration[step]({ exec: (s) => run.push(s) }); return run.join('\n'); };

  it('the Postgres file holds the table and every index, idempotent, and changes no stored row', () => {
    expect(TABLES).toEqual({ kya_liability: 'liability_id' });
    expect(pg).toContain("CREATE TABLE IF NOT EXISTS kya_liability (\n    liability_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',\n    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n    updated_at TIMESTAMPTZ\n);");
    for (const index of [...INDEXES, ...PAYMENTS_INDEXES]) expect(pg).toContain(statement(index));
    expect(names(pg, INDEX_RE)).toEqual([
      'idx_financial_ledger_seller', 'idx_kya_liability_dispute', 'idx_kya_liability_operator', 'idx_kya_liability_run', 'idx_kya_liability_status', 'idx_kya_requests_reservation', 'idx_pay_disputes_agent_purchase'
    ]);
    expect(names(pg, /CREATE UNIQUE INDEX IF NOT EXISTS (\w+)/g)).toEqual(['idx_kya_liability_dispute']);
    expect(pg).not.toMatch(/\b(DROP|ALTER|DELETE|TRUNCATE|UPDATE|INSERT)\b/i);
    expect(pg).not.toMatch(/CREATE (TABLE|(UNIQUE )?INDEX) (?!IF NOT EXISTS)/);
  });
  it('the ledger and dispute indexes are made only where their table exists', () => {
    for (const index of PAYMENTS_INDEXES) expect(pg.replace(/\s+/g, ' ')).toContain(`DO $$ BEGIN IF to_regclass('${index[0]}') IS NOT NULL THEN ${statement(index)} END IF; END $$;`);   // a block each: one that fails does not undo the other
  });
  it('the indexes serve an equality read in the order db_ops.query answers in', () => {
    const order = /ORDER BY (\w+) DESC LIMIT/.exec(read('../../../shared/common/database-pg.js').split('async query(')[1])[1];
    for (const [table, value] of [['kya_liability', 'status'], ['kya_liability', 'operatorId'], ['kya_requests', 'reservationId'], ['financial_ledger', 'sellerId'], ['pay_disputes', 'agentPurchase']]) {
      expect([...INDEXES, ...PAYMENTS_INDEXES].filter(([t, , fs]) => t === table && fs[0] === value).map(([, , fs]) => fs), `${table}.${value}`).toEqual([[value, order]]);
    }
  });
  it('init-postgres.sql holds the same statements, after the 032 block', () => {
    const init = read('../../../shared/common/init-postgres.sql');
    const body = pg.slice(pg.indexOf('CREATE TABLE')).trim();
    expect(init).toContain(body);
    expect(init.indexOf(body)).toBeGreaterThan(init.indexOf('idx_kya_reputation_events_run'));
  });
  it('the SQLite twin makes the same table and indexes, without the ledger and dispute ones', () => {
    const up = jsRun('up');
    const left = PAYMENTS_INDEXES.map(([t, s]) => `idx_${t}_${s}`);
    expect(names(up, TABLE_RE)).toEqual(names(pg, TABLE_RE));
    expect(names(up, INDEX_RE)).toEqual(names(pg, INDEX_RE).filter(n => !left.includes(n)));
  });
  it('run twice it changes nothing; one case per dispute; down takes away only what it made', () => {
    const db = new Database(':memory:');
    try {
      kyaIdentity.up(db);
      const schema = () => db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
      const before = schema();
      migration.up(db);
      const made = schema();
      const put = (id, disputeId) => db.prepare('INSERT INTO kya_liability (liability_id, data) VALUES (?, ?)').run(id, JSON.stringify({ disputeId }));
      put('KLB-A', 'PDS-a');
      migration.up(db);
      expect(schema()).toEqual(made);
      expect(db.prepare('SELECT liability_id FROM kya_liability').all()).toEqual([{ liability_id: 'KLB-A' }]);
      expect(() => put('KLB-B', 'PDS-a')).toThrow(/UNIQUE/);
      migration.down(db);
      expect(schema()).toEqual(before);
    } finally { db.close(); }
  });
  it('is registered after 032; the id map knows the table; the K1 to K3 maps are unchanged', () => {
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/\{ version: '032', name: 'kya-behaviour', migration: kyaBehaviour \},\n\s+\{ version: '033', name: 'kya-liability', migration: kyaLiability \}/);
    expect(read('../../../shared/common/database.js')).toContain("kya_liability: 'liability_id'");
    expect(KYA_K4_TABLES).toEqual(TABLES);
    expect(Object.isFrozen(KYA_K4_TABLES)).toBe(true);
    expect(KYA_TABLES).toEqual(K1_TABLES);
    for (const map of [KYA_TABLES, KYA_K2_TABLES, KYA_K3_TABLES]) expect(map).not.toHaveProperty('kya_liability');
  });
  it('a missing K4 table is told apart from a missing K1, K2 or K3 table; its codes may be shown', () => {
    expect(isMissingKyaK4Table(missing('kya_liability'))).toBe(true);
    for (const other of [isMissingKyaTable, isMissingKyaK2Table, isMissingK3Table]) expect(other(missing('kya_liability'))).toBe(false);
    for (const t of [...Object.keys({ ...KYA_TABLES, ...KYA_K2_TABLES, ...KYA_K3_TABLES }), 'financial_ledger', 'pay_disputes']) expect(isMissingKyaK4Table(missing(t)), t).toBe(false);
    expect(isMissingKyaK4Table(new Error('no such table: kya_liability'))).toBe(true);
    for (const code of ['migration_033_missing', 'liability_off', 'posting_invalid', 'posting_conflict', 'reserve_unreadable', 'managed_type', 'entry_id_invalid']) expect(publicCode(code)).toBe(code);
    expect(publicReason('liability_off:migration_033_missing')).toBe('liability_off:migration_033_missing');
  });
});

describe('the liability store', () => {
  const FIELDS = 'liabilityId disputeId checkoutId requestId mandateId agentId operatorId keyRef status version proposal pendingApproval confirmed reopened recovery attention attentionCodes history createdAt updatedAt runId simulated';
  it('holds exactly its fields under the key of the migration; an unlisted one never reaches the database', async () => {
    const db = fakeQueryDb(); const { liability } = createKyaStores({ getDb: () => db });
    expect([...STORE_FIELDS.kya_liability].sort()).toEqual(FIELDS.split(' ').sort());
    expect([ID_FIELD.kya_liability, liability.idField, liability.pk]).toEqual(['liabilityId', 'liabilityId', KYA_K4_TABLES.kya_liability]);
    const row = { liabilityId: 'KLB-A', disputeId: 'PDS-a', status: 'proposed', version: 1, runId: 'R1', simulated: true };
    await liability.put({ ...row, principalId: 'BYR-ABCDEFGHIJ', principalHash: 'kpr_x', counterparty: 'SLR-A1', cause: 'friendly_fraud' });
    expect(await liability.get('KLB-A')).toEqual(row);
    expect(JSON.stringify([...db.tables.get('kya_liability').values()])).not.toMatch(/BYR-|kpr_|SLR-|friendly/);
    expect(await liability.listWhere('status', 'proposed')).toEqual([row]);
  });
  it('the shared stores load no K4 file', () => {
    expect(findImports(read('../stores.js')).filter(s => /k4|liability/i.test(s))).toEqual([]);
  });
  it('the statuses of a case', () => {
    expect(LIABILITY_STATUSES).toEqual(['proposed', 'confirmed', 'recovered', 'reversed']);
    expect(Object.isFrozen(LIABILITY_STATUSES)).toBe(true);
  });
});
