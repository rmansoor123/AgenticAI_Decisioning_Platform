// seller plan S2 Task 4: the backfill, on SQLite (helpers/sqlite-db.js).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { runBackfillCli, USAGE } from '../backfill-cli.js';
import { recordLinkAssessment } from '../record.js';
import { KEY, sqliteDb } from './helpers/sqlite-db.js';

const env = { PAYMENTS_HASH_KEY: KEY };
let t, lines, touched;
beforeEach(() => { t = sqliteDb(); lines = []; touched = 0; });
afterEach(() => t.sqlite.close());
const run = (argv, over = {}) => { lines = []; return runBackfillCli({ argv, env, initDb: async () => { touched++; }, backendType: () => 'postgres', getDb: () => t.db, log: (l) => lines.push(l), batch: 3, ...over }); };
const tax = (n) => ({ taxId: `91827${String(n).padStart(4, '0')}` });
function world() {
  t.put('SLR0', { ...tax(1), status: 'BLOCKED' }); t.put('SLR1', tax(1)); t.put('SLR9', tax(1)); // apart: in different batches
  for (let i = 2; i < 8; i++) t.put(`SLR${i}`, tax(100 + i));
  t.put('SLRX', { businessName: 'N/A', email: { a: 1 } });
}
const all = () => t.sqlite.prepare('SELECT * FROM sellers ORDER BY seller_id').all();

describe('seller:link-backfill', () => {
  it('without exactly one of the two flags: help and exit 2, no database', async () => {
    for (const argv of [[], ['--apply', '--dry-run'], ['--aply'], ['--apply', 'x']]) { expect(await run(argv)).toBe(2); expect(lines).toEqual([USAGE]); }
    expect(await run(['--help'])).toBe(0);
    expect(touched).toBe(0);
  });
  it('refuses without key, Postgres or table', async () => {
    for (const flag of ['--dry-run', '--apply']) {
      await expect(run([flag], { env: {} })).rejects.toThrow('refused: hash_key_missing');
      await expect(run([flag], { backendType: () => 'sqlite' })).rejects.toThrow('refused: not_postgres');
      const none = sqliteDb({ migrated: false });
      await expect(run([flag], { getDb: () => none.db })).rejects.toThrow('refused: migration_034_missing');
    }
  });
  it('the dry run counts and writes nothing', async () => {
    world();
    const before = all();
    expect(await run(['--dry-run'])).toBe(0);
    expect(lines).toEqual(['fingerprints to save: 10 sellers (0 simulated, 1 without a comparable detail)', 'details: taxId 9', 'stated but not readable: email 1',
      'assessments to make: 10, and those who share a detail with a seller above', 'failures: none', 'dry run: nothing was written']);
    expect([all(), t.prints()]).toEqual([before, []]);
    expect(t.log.every(q => !/^\s*(UPDATE|INSERT|DELETE)/.test(q.sql))).toBe(true);
  });
  it('saves all fingerprints before the first assessment, across batches; again it finds nothing to do', async () => {
    world();
    expect(await run(['--apply'])).toBe(0);
    expect(lines).toEqual(['fingerprints: 10 sellers, 9 details, failures: none', 'assessments: 10 sellers, failures: none', 'answers: linked_to_blocked 2, no_blocked_seller 8; the wider circle not read completely: 0']);
    expect(t.row('SLR0').linkAssessment).toMatchObject({ linkCount: 2, blocked: null });
    expect([t.row('SLR1'), t.row('SLR9')].map(r => r.linkAssessment.blocked)).toEqual(['linked_to_blocked', 'linked_to_blocked']);
    const [rows, prints] = [all(), t.prints()];
    expect(await run(['--apply'])).toBe(0);
    expect(lines.slice(0, 2)).toEqual(['fingerprints: 0 sellers, 0 details, failures: none', 'assessments: 0 sellers, failures: none']);
    expect([all(), t.prints()]).toEqual([rows, prints]);
  });
  it('goes on after an interruption, in either part', async () => {
    for (const broken of ['INSERT INTO seller_fingerprints', 'UPDATE sellers']) {
      t.sqlite.close(); t = sqliteDb(); world();
      let left = 4;
      const dying = { ...t.db, run: async (sql, p) => { if (sql.startsWith(broken) && left-- <= 0) throw Object.assign(new Error('gone'), { code: '57P01' }); return t.db.run(sql, p); } };
      expect(await run(['--apply'], { getDb: () => dying })).toBe(1);
      expect(lines.some(l => l.startsWith('stopped'))).toBe(true);
      expect(await run(['--apply'])).toBe(0);
      expect(all().every(r => JSON.parse(r.data).linkAssessment.status === 'done')).toBe(true);
      expect(['SLR1', 'SLR9'].map(id => t.row(id).linkAssessment.blocked)).toEqual(['linked_to_blocked', 'linked_to_blocked']);
    }
  });
  it('a seller assessed before the older ones had fingerprints is assessed again', async () => {
    t.put('NEW', tax(1));
    await recordLinkAssessment({ db: t.db, sellerId: 'NEW', env, isPostgres: () => true }).stored;
    expect(t.row('NEW').linkAssessment).toMatchObject({ status: 'done', linkCount: 0 });
    await new Promise(r => setTimeout(r, 5));
    t.put('OLD', { ...tax(1), status: 'BLOCKED' });
    expect(await run(['--apply'])).toBe(0);
    expect(t.row('NEW').linkAssessment.blocked).toBe('linked_to_blocked');
    expect(await run(['--dry-run'])).toBe(0);
    expect(lines[3]).toMatch(/^assessments to make: 0,/);
  });
  it('one bad seller is counted by its code and stops nobody; nothing readable is printed', async () => {
    world();
    const bad = { ...t.db, run: async (sql, p) => { if (sql.startsWith('INSERT') && p[0] === 'SLR3') throw Object.assign(new Error(`Key=(${p[2]})`), { code: '23505' }); return t.db.run(sql, p); } };
    expect(await run(['--apply'], { getDb: () => bad })).toBe(1);
    expect(lines.slice(0, 2)).toEqual(['fingerprints: 10 sellers, 8 details, failures: query_failed 1', 'assessments: 10 sellers, failures: fingerprints_missing 1']);
    expect(lines.join()).not.toMatch(/SLR|slk_|91827/);
  });
});
