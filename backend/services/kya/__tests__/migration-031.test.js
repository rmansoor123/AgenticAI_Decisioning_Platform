// backend/services/kya/__tests__/migration-031.test.js — plan K2 Task 1 (rulings 2, 3, 15): idempotent DDL mirrored in
// init-postgres.sql, its own table map (K1's stays as it was), the three stores, the K2 ids and the bounded history reads.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import migration, { TABLES, INDEXES } from '../../../shared/common/migrations/031-kya-verification.js';
import { TABLES as K1_TABLES } from '../../../shared/common/migrations/030-kya-identity.js';
import * as topics from '../../../streaming/private-topics.js';
import { KYA_TABLES, KYA_K2_TABLES, isMissingKyaTable, isMissingKyaK2Table } from '../tables.js';
import { createKyaStores, STORE_FIELDS, ID_FIELD } from '../stores.js';
import * as C from '../constants.js';
import { verificationIdFor, actionIdFor, pageIdFor, checkoutIdFor, requestIdOfCheckout, newRequestId } from '../ids.js';
import { publicCode, publicReason } from '../public-codes.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const missing = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });
const names = (sql, re) => [...sql.matchAll(re)].map(m => m[1]).sort();
const TABLE_RE = /CREATE TABLE IF NOT EXISTS (\w+)/g;
const INDEX_RE = /CREATE INDEX IF NOT EXISTS (\w+)/g;
const PAYMENTS_INDEX = 'idx_pay_checkouts_agent_ref';

describe('migration 031', () => {
  const pg = read('../../../shared/common/migrations/031-kya-verification.pg.sql');
  const jsRun = (step) => { const run = []; migration[step]({ exec: (s) => run.push(s) }); return run.join('\n'); };
  it('the Postgres file holds the DDL of all three tables and every index, idempotent', () => {
    for (const [t, pk] of Object.entries(TABLES)) expect(pg).toContain(`CREATE TABLE IF NOT EXISTS ${t} (\n    ${pk} TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',\n    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n    updated_at TIMESTAMPTZ\n);`);
    for (const [t, s, fs] of INDEXES) {
      const idx = `CREATE INDEX IF NOT EXISTS idx_${t}_${s} ON ${t} (${fs.map(f => `(data->>'${f}')`).join(', ')});`;
      expect(pg, idx).toContain(idx);
    }
    expect(pg).not.toMatch(/\b(DROP|ALTER|DELETE|TRUNCATE)\b/i);
    expect(pg).not.toMatch(/CREATE (TABLE|INDEX) (?!IF NOT EXISTS)/);
    expect(INDEXES.map(([t, s]) => `${t}.${s}`)).toEqual([
      ...['checkout', 'request', 'ts', 'result_ts', 'operator_ts', 'agent_ts', 'run'].map(s => `kya_verifications.${s}`),
      ...['verification', 'policy_ts', 'subject_ts', 'ts', 'run'].map(s => `kya_actions.${s}`), 'kya_pages.run'
    ]);
  });
  it('the Payments index is partial and only made where the table exists', () => {
    expect(pg).toMatch(/IF to_regclass\('pay_checkouts'\) IS NOT NULL THEN\s+CREATE INDEX IF NOT EXISTS idx_pay_checkouts_agent_ref ON pay_checkouts \(\(data->>'agentRequestRef'\)\) WHERE \(data->>'agentRequestRef'\) IS NOT NULL;\s+END IF;/);
  });
  it('init-postgres.sql holds the same statements, after the 030 block', () => {
    const init = read('../../../shared/common/init-postgres.sql');
    const body = pg.slice(pg.indexOf('CREATE TABLE')).trim();
    expect(init).toContain(body);
    expect(init.indexOf(body)).toBeGreaterThan(init.indexOf('idx_kya_ground_truth_run'));
  });
  it('the SQLite twin makes the same tables and indexes, without the Payments one, and drops only those', () => {
    const up = jsRun('up'); const down = jsRun('down');
    expect(names(up, TABLE_RE)).toEqual(names(pg, TABLE_RE));
    expect(names(up, INDEX_RE)).toEqual(names(pg, INDEX_RE).filter(n => n !== PAYMENTS_INDEX));
    expect(names(pg, INDEX_RE)).toContain(PAYMENTS_INDEX);
    expect(names(down, /DROP TABLE IF EXISTS (\w+)/g)).toEqual(names(up, TABLE_RE));
    expect(names(down, /DROP INDEX IF EXISTS (\w+)/g)).toEqual(names(up, INDEX_RE));
  });
  it('is registered after 030; the id map knows every table; the K1 map is unchanged', () => {
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/\{ version: '030', name: 'kya-identity', migration: kyaIdentity \},\n\s+\{ version: '031', name: 'kya-verification', migration: kyaVerification \}/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(TABLES)) expect(db).toContain(`${t}: '${pk}'`);
    expect(KYA_K2_TABLES).toEqual(TABLES);
    expect(Object.isFrozen(KYA_K2_TABLES)).toBe(true);
    expect(KYA_TABLES).toEqual(K1_TABLES);
  });
  it('a missing K2 table is told apart from a missing K1 table', () => {
    for (const t of Object.keys(KYA_K2_TABLES)) { expect(isMissingKyaK2Table(missing(t)), t).toBe(true); expect(isMissingKyaTable(missing(t)), t).toBe(false); }
    for (const t of [...Object.keys(KYA_TABLES), 'pay_checkouts']) expect(isMissingKyaK2Table(missing(t)), t).toBe(false);
    expect(isMissingKyaK2Table(new Error('no such table: kya_pages'))).toBe(true);
    expect(isMissingKyaK2Table(Object.assign(new Error('column x does not exist'), { code: '42703' }))).toBe(false);
  });
});

describe('the K2 stores', () => {
  const ROWS = {
    verifications: ['kya_verifications', 'verificationId', 'verificationId version requestId checkoutId ts result codes mandateCheck headroom operatorStanding operatorId agentId keyRef mandateId reservationId amountCents currency hijack hijackLater decision outcome outcomeAt createdAt updatedAt runId simulated'],
    actions: ['kya_actions', 'actionId', 'actionId verificationId checkoutId subjectKind subjectId policyId policyVersion mode fallback action outcome reasonCodes late ts createdAt runId simulated'],
    pages: ['kya_pages', 'pageId', 'pageId counterparty category text textHash scan steer createdAt updatedAt runId simulated']
  };
  it('hold exactly their fields; a principal id, a card and an IP never reach the database', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    for (const [name, [table, idField, fields]] of Object.entries(ROWS)) {
      expect([...STORE_FIELDS[table]].sort(), table).toEqual(fields.split(' ').sort());
      expect(ID_FIELD[table]).toBe(idField);
      expect(s[name].pk).toBe(KYA_K2_TABLES[table]);
      const row = { [idField]: `id-${name}`, runId: 'R1', simulated: true };
      await s[name].put({ ...row, principalId: 'BYR-ABCDEFGHIJ', principalHash: 'kpr_x', card: '4111111111111111', cardToken: 'tok_x', ip: '203.0.113.7' });
      expect(await s[name].get(`id-${name}`)).toEqual(row);
      expect(JSON.stringify([...db.tables.get(table).values()])).not.toMatch(/BYR-|kpr_|4111|tok_|203\.0/);
    }
    expect(STORE_FIELDS.kya_requests).toContain('pageIds');
  });
  it.each([['listByAgentSince', 'agentId', 'operatorId'], ['listByOperatorSince', 'operatorId', 'agentId']])('%s: one bounded query, this subject only, truncation flagged', async (method, field, other) => {
    const db = fakeQueryDb(); const { verifications: v } = createKyaStores({ getDb: () => db });
    for (let i = 0; i < 5; i++) await v.put({ verificationId: `KVR-${i}`, [field]: 'X-A', [other]: 'X-B', ts: `2026-12-24T10:0${i}:00.000Z` });
    await v.put({ verificationId: 'KVR-other', [field]: 'X-B', [other]: 'X-A', ts: '2026-12-24T10:04:00.000Z' });
    db.calls.length = 0;
    const since = '2026-12-24T10:02:00.000Z';
    const all = await v[method]('X-A', since, 3);
    expect(all.rows.map(r => r.verificationId).sort()).toEqual(['KVR-2', 'KVR-3', 'KVR-4']);
    expect(all.truncated).toBe(false);
    expect(db.calls).toHaveLength(1);
    expect(JSON.stringify(db.calls[0])).toContain(`data->>'${field}' = ? AND data->>'ts' >= ?`);
    const cut = await v[method]('X-A', since, 2);
    expect([cut.rows.length, cut.truncated]).toEqual([2, true]);
    db.calls.length = 0;
    for (const args of [['', since, 2], [undefined, since, 2], ['X-A', 'yesterday', 2], ['X-A', since, 0], ['X-A', since, undefined]]) await expect(v[method](...args), String(args)).rejects.toMatchObject({ code: 'kya_query_invalid' });
    expect(db.calls).toEqual([]);
  });
});

describe('K2 ids, topics and codes', () => {
  const REQ = 'KRQ-ABCDEFGHIJKLMNOP';
  it('the checkout id leads back to its request', () => {
    expect(checkoutIdFor(REQ)).toBe('CHK-ABCDEFGHIJKLMNOP');
    for (const id of [REQ, newRequestId()]) { expect(C.AGENT_CHECKOUT_ID_RE.test(checkoutIdFor(id))).toBe(true); expect(requestIdOfCheckout(checkoutIdFor(id))).toBe(id); }
    for (const bad of [undefined, null, '', 'KRQ-ABC', 'KRS-ABCDEFGHIJKLMNOP', `${REQ}\n`, [REQ]]) expect(() => checkoutIdFor(bad), String(bad)).toThrow(/id_seed_invalid/);
    for (const other of [undefined, null, '', 'CHK-ABC-12', 'CHK-ABCDEFGHIJKLMNOPA', 'CHK-ABCDEFGHIJKLMNOQ', REQ, ['CHK-ABCDEFGHIJKLMNOP']]) expect(requestIdOfCheckout(other), String(other)).toBeNull();
    expect(C.AGENT_CHECKOUT_ID_RE.source).toBe('^CHK-[A-P]{16}$');
  });
  it('verification, action and page ids are pure functions of what they name', () => {
    expect(C.ID_PREFIXES).toMatchObject({ verification: 'KVR-', action: 'KAC-', page: 'KPG-' });
    for (const [fn, re, args, others] of [
      [verificationIdFor, C.VERIFICATION_ID_RE, [REQ], [['KRQ-BBBBBBBBBBBBBBBB']]],
      [actionIdFor, C.ACTION_ID_RE, ['KVR-A', 'TS-X'], [['KVR-A', 'TS-Y'], ['KVR-B', 'TS-X']]],
      [pageIdFor, C.PAGE_ID_RE, ['3101', 'p1'], [['3101', 'p2'], ['3101']]]
    ]) {
      expect(fn(...args)).toMatch(re);
      expect(fn(...args)).toBe(fn(...args));
      for (const o of others) expect(fn(...o)).not.toBe(fn(...args));
      for (const bad of [[], [''], [undefined], [args[0], '']].filter(b => fn !== verificationIdFor || b.length < 2)) expect(() => fn(...bad), String(bad)).toThrow(/id_seed_invalid/);
    }
  });
  it('topics come from the privacy guard; the two off reasons may be shown', () => {
    expect([C.PAYMENTS_CHECKOUT_TOPIC, C.PAYMENTS_ISSUER_TOPIC, C.RISK_EVENT_DOMAIN]).toEqual([topics.PAYMENTS_CHECKOUT_TOPIC, topics.PAYMENTS_ISSUER_TOPIC, 'kya']);
    for (const code of ['migration_031_missing', 'verification_off']) { expect(publicCode(code)).toBe(code); expect(publicReason(code)).toBe(code); }
    expect(publicReason('verification_off:migration_031_missing')).toBe('verification_off:migration_031_missing');
  });
});
