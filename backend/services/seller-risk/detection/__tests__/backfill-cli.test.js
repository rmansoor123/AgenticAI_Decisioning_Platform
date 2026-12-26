// seller plan S3 Task 3: the backfill of the review priorities, on SQLite.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { runBackfillCli, USAGE } from '../backfill-cli.js';
import { runBackfillCli as runLinkBackfill } from '../../links/backfill-cli.js';
import { KEY, sqliteDb } from '../../links/__tests__/helpers/sqlite-db.js';
import { BAD, BLOCKED_LINK, confirmed, GOOD, honestOf, honestWithAnswers, LATER, linksOf } from './helpers.js';

let t, lines, touched;
beforeEach(() => { t = sqliteDb(); lines = []; touched = 0; });
afterEach(() => t.sqlite.close());
const run = (argv = [], over = {}) => { lines = []; return runBackfillCli({ argv, initDb: async () => { touched++; }, backendType: () => 'postgres', getDb: () => t.db, log: (l) => lines.push(l), batch: 3, ...over }); };
const all = () => t.sqlite.prepare('SELECT * FROM sellers ORDER BY seller_id').all();
const put = (id, honestAssessment, linkAssessment = linksOf(), more = {}) => t.put(id, { honestAssessment, linkAssessment, kept: 1, ...more });
function world() {
  for (let i = 0; i < 5; i++) put(`S${i}`, honestOf(GOOD));
  put('S5', honestOf(BAD), BLOCKED_LINK); put('S6', honestOf([])); t.put('S7', { linkAssessment: linksOf() }); t.put('S8', {});
}

describe('seller:priority-backfill', () => {
  it('a flag that it does not know: help and exit 2, no database; help: 0', async () => {
    for (const argv of [['--aply'], ['--apply', 'x'], ['--apply', '--dry-run']]) { expect(await run(argv)).toBe(2); expect(lines).toEqual([USAGE]); }
    expect(await run(['--help'])).toBe(0);
    expect(touched).toBe(0);
  });
  it('refuses without the right points or Postgres', async () => {
    for (const argv of [[], ['--apply']]) {
      await expect(run(argv, { readPoints: () => { throw Object.assign(new Error('x'), { code: 'points_changed' }); } })).rejects.toThrow('refused: points_changed');
      await expect(run(argv, { backendType: () => 'sqlite' })).rejects.toThrow('refused: not_postgres');
    }
  });
  it('only looks unless it is told to write', async () => {
    world();
    const before = all();
    for (const argv of [[], ['--dry-run']]) {
      expect(await run(argv)).toBe(0);
      expect(lines).toEqual(['sellers: 9 (2 without an honest assessment, they get no priority)', 'unclear: none', 'priorities to make: 7; all in the end: high 1, normal 6', 'only looked: nothing was written']);
    }
    expect(all()).toEqual(before);
    expect(t.log.every(q => q.sql.startsWith('SELECT'))).toBe(true);
  });
  it('--apply makes what is missing, across batches; again it writes nothing', async () => {
    world();
    expect(await run(['--apply'])).toBe(0);
    expect(lines.at(-1)).toBe('done: recorded 7; failures: none');
    expect(t.row('S5')).toMatchObject({ kept: 1, status: 'ACTIVE', reviewPriority: { priority: 'high' } });
    for (const id of ['S7', 'S8']) expect(t.row(id)).not.toHaveProperty('reviewPriority');
    const rows = all();
    expect(await run(['--apply'])).toBe(0);
    expect(lines.slice(2)).toEqual(['priorities to make: 0; all in the end: high 1, normal 6', 'done: none; failures: none']);
    expect(all()).toEqual(rows);
  });
  it('finds those that are older than an assessment, and damaged ones', async () => {
    world(); await run(['--apply']);
    t.put('S0', { ...t.row('S0'), linkAssessment: { ...BLOCKED_LINK, at: '2026-12-26T11:00:00.000Z' } });
    t.put('S1', { ...t.row('S1'), reviewPriority: { ...t.row('S1').reviewPriority, priority: 'low' } });
    expect(await run(['--apply'])).toBe(0);
    expect(lines.at(-1)).toBe('done: recorded 2; failures: none');
    expect(['S0', 'S1'].map(id => t.row(id).reviewPriority.priority)).toEqual(['high', 'normal']);
  });
  it('repairs a priority whose own time is damaged, once; an assessment without a readable time is unclear', async () => {
    world(); await run(['--apply']);
    t.put('S0', { ...t.row('S0'), reviewPriority: { ...t.row('S0').reviewPriority, at: 'x' } });
    expect(await run(['--apply'])).toBe(0);
    expect(lines.at(-1)).toBe('done: recorded 1; failures: none');
    await run(['--apply']);
    expect(lines.at(-1)).toBe('done: none; failures: none');
    put('U1', honestOf(GOOD, { at: 'x' })); put('U2', honestOf(GOOD), linksOf({ at: 'x' }));
    expect(await run()).toBe(1);
    expect(lines[1]).toBe('unclear: time_unreadable 2');
    expect(await run(['--apply'])).toBe(1);
  });
  it('a priority that is not current only because details changed is as good as it can be: nothing is left to do', async () => {
    put('A', honestWithAnswers([confirmed('bank', 'verified')])); put('B', honestOf(GOOD), linksOf({ at: LATER, different: { bankAccount: 2 } }));
    await run(['--apply']);
    expect(lines.at(-1)).toBe('done: recorded 2; failures: none');
    expect(await run(['--apply'])).toBe(0);
    expect(lines.slice(2)).toEqual(['priorities to make: 0; all in the end: normal 2', 'done: none; failures: none']);
  });
  it('writes nothing at all while something is unclear, and says what', async () => {
    world();
    put('U1', honestOf(GOOD), null); put('U2', honestOf(GOOD), linksOf({ status: 'unavailable' }));
    put('U3', { ...honestOf(GOOD), checks: [{ check: 'bank' }] }); put('U4', honestOf(GOOD), linksOf(), { reviewPriority: { version: 'seller-priority-v2' } });
    const before = all();
    expect(await run()).toBe(1);
    expect(lines[1]).toBe('unclear: checks_unreadable 1, links_not_done 2, other_version 1');
    expect(await run(['--apply'])).toBe(1);
    expect(lines.at(-1)).toBe('refused: some sellers are unclear; nothing was written');
    expect(all()).toEqual(before);
  });
  it('goes on after an interruption; a page of failures stops it; nothing readable is printed', async () => {
    world();
    let left = 1;
    const dying = { ...t.db, run: async (sql, p) => { if (left-- <= 0) throw Object.assign(new Error(`Key=(${p[1]})`), { code: '57P01' }); return t.db.run(sql, p); } };
    expect(await run(['--apply'], { getDb: () => dying })).toBe(1);
    expect(lines.slice(3)).toEqual(['stopped: every seller of a batch failed', 'done: recorded 1; failures: 57P01 5']);
    expect(lines.join()).not.toMatch(/S\d/);
    expect(await run(['--apply'])).toBe(0);
    expect(lines.at(-1)).toBe('done: recorded 6; failures: none');
  });
  it('one that takes too long is a failure and writes nothing afterwards', async () => {
    world();
    const slow = { ...t.db, getById: async (...a) => { if (a[2] === 'S5') await new Promise(r => setTimeout(r, 60)); return t.db.getById(...a); } };
    expect(await run(['--apply'], { getDb: () => slow, limitMs: 30 })).toBe(1);
    expect(lines.at(-1)).toBe('done: recorded 6; failures: timeout 1');
    await new Promise(r => setTimeout(r, 60));
    expect(t.row('S5')).not.toHaveProperty('reviewPriority');
  });
});

it('seller:link-backfill renews a priority that is there, and makes none', async () => {
  const links = () => runLinkBackfill({ argv: ['--apply'], env: { PAYMENTS_HASH_KEY: KEY }, initDb: async () => {}, backendType: () => 'postgres', getDb: () => t.db, log: () => {} });
  const tax = { taxId: '918273645' };
  put('A', honestOf(GOOD), linksOf(), tax); await run(['--apply']);
  expect(t.row('A').reviewPriority.priority).toBe('normal');
  t.put('OLD', { ...tax, status: 'BLOCKED' }); put('B', honestOf(GOOD), linksOf(), tax);
  expect(await links()).toBe(0);
  expect(t.row('A').reviewPriority).toMatchObject({ priority: 'high', madeFrom: { links: { at: t.row('A').linkAssessment.at } } });
  expect([t.row('B').linkAssessment.blocked, 'reviewPriority' in t.row('B')]).toEqual(['linked_to_blocked', false]);
});
