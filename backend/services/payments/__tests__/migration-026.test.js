// backend/services/payments/__tests__/migration-026.test.js — ruling 7: idempotent, mirrored in init-postgres.sql, registered.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/026-payments-checkout.js';
import { PAYMENTS_TABLES, isMissingPaymentsTable } from '../tables.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG = [
  "CREATE TABLE IF NOT EXISTS pay_cards (\n    card_token TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE TABLE IF NOT EXISTS pay_checkouts (\n    checkout_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE TABLE IF NOT EXISTS pay_scores (\n    checkout_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE TABLE IF NOT EXISTS pay_ground_truth (\n    label_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_card_ts ON pay_checkouts ((data->>'cardFingerprint'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_device_ts ON pay_checkouts ((data->>'deviceKey'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ip_ts ON pay_checkouts ((data->>'ipKey'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_bin_ts ON pay_checkouts ((data->>'bin'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ship_ts ON pay_checkouts ((data->>'shippingHash'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_buyer_ts ON pay_checkouts ((data->>'buyerId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ts ON pay_checkouts ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_run ON pay_checkouts ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_scores_ts ON pay_scores ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_scores_band_ts ON pay_scores ((data->>'band'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_scores_run ON pay_scores ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_cards_run ON pay_cards ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_ground_truth_run ON pay_ground_truth ((data->>'runId'));"
];

describe('026-payments-checkout migration', () => {
  it('SQLite twin creates and drops only the four P1 tables', () => {
    const up = []; migration.up({ exec: (s) => up.push(s) });
    expect(TABLES).toEqual(PAYMENTS_TABLES);
    expect(up.filter(s => /CREATE TABLE/.test(s))).toHaveLength(4);
    const down = []; migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toMatch(/DROP TABLE IF EXISTS pay_ground_truth/);
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (payments|risk_events|auth_events)\b/);
  });
  it('the Postgres twin and init-postgres.sql carry the same DDL; idempotent; no destructive statement; registered; id map', () => {
    for (const text of [read('../../../shared/common/migrations/026-payments-checkout.pg.sql'), read('../../../shared/common/init-postgres.sql')]) for (const s of PG) expect(text).toContain(s);
    const norm = (x) => x.replace(/\s+/g, ' ').trim();
    const pgBody = read('../../../shared/common/migrations/026-payments-checkout.pg.sql').split('\n').filter(l => !l.startsWith('--')).join('\n');
    expect(norm(read('../../../shared/common/init-postgres.sql'))).toContain(norm(pgBody));
    for (const t of Object.keys(PAYMENTS_TABLES)) expect(norm(pgBody)).toContain(`${t} (`);
    expect(pgBody.match(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\),\s+updated_at TIMESTAMPTZ/g)).toHaveLength(4);
    expect(pgBody).toContain("CREATE INDEX IF NOT EXISTS idx_pay_cards_fp ON pay_cards ((data->>'fingerprint'));");
    expect(read('../../../shared/common/migrations/026-payments-checkout.pg.sql')).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '026', name: 'payments-checkout'/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(PAYMENTS_TABLES)) expect(db).toContain(`${t}: '${pk}'`);
  });
  it('isMissingPaymentsTable is table-specific', () => {
    expect(isMissingPaymentsTable(Object.assign(new Error('relation "pay_checkouts" does not exist'), { code: '42P01' }))).toBe(true);
    expect(isMissingPaymentsTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingPaymentsTable(new Error('no such table: pay_scores'))).toBe(true);
    expect(isMissingPaymentsTable(Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }))).toBe(false);
    expect(isMissingPaymentsTable(new Error('connection refused'))).toBe(false);
    expect(isMissingPaymentsTable(Object.assign(new Error('column "x" of relation "pay_checkouts" does not exist'), { code: '42703' }))).toBe(false);
    expect(isMissingPaymentsTable(new Error('column "x" of relation "pay_checkouts" does not exist'))).toBe(false);
    expect(isMissingPaymentsTable(Object.assign(new Error('relation "pay_cards" does not exist'), { code: '42P01' }))).toBe(true);
    expect(isMissingPaymentsTable(new Error('no such table: auth_events'))).toBe(false);
    expect(isMissingPaymentsTable(null)).toBe(false);
  });
});
