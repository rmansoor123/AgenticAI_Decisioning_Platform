// seller plan S3 Task 3: recording the review priority. The statement runs on SQLite (links/__tests__/helpers/sqlite-db.js), and on Postgres in the
// controller's script.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { recordReviewPriority, renewReviewPriority } from '../record.js';
import { sqliteDb } from '../../links/__tests__/helpers/sqlite-db.js';
import { AT, BAD, BLOCKED_LINK, GOOD, LATER, honestOf, linksOf } from './helpers.js';

let t, warn;
const NOW = Date.parse('2026-12-26T12:00:00.000Z');
beforeEach(() => { t = sqliteDb({ migrated: false }); warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { t.sqlite.close(); vi.restoreAllMocks(); });
const run = (over = {}) => ({ db: t.db, sellerId: 'S', now: () => NOW, isPostgres: () => true, ...over });
const renew = (over) => renewReviewPriority(run(over));
const row = () => t.row('S');
const writes = () => t.log.filter(q => q.sql.startsWith('UPDATE')).length;
const pointsFault = () => { throw Object.assign(new Error('x'), { code: 'points_changed' }); };

describe('renewReviewPriority', () => {
  it('stores the priority with its reasons and what it was made from, in this one field', async () => {
    const before = { status: 'UNDER_REVIEW', other: { kept: 1 }, honestAssessment: honestOf(BAD), linkAssessment: BLOCKED_LINK };
    t.put('S', before);
    expect(await renew()).toBe('recorded');
    const { reviewPriority, ...rest } = row();
    expect(rest).toEqual({ sellerId: 'S', ...before });
    expect(reviewPriority).toEqual({
      version: 'seller-priority-v1', priority: 'high', sum: 33, basedOn: { answered: 3, of: 9 }, notes: [], at: new Date(NOW).toISOString(),
      items: [{ code: 'linked_to_blocked', points: 17 }, { code: 'bank_mismatch', points: 10 }, { code: 'email_disposable', points: 6 }, { code: 'identity_confirmed', points: 0 }],
      madeFrom: { checks: { version: 'seller-honest-v2', at: AT, renewedAt: null }, links: { version: 'seller-links-v1', at: AT, renewedAt: null } },
    });
    expect(JSON.stringify(reviewPriority)).not.toContain('SLR-OLD');
  });
  it('again nothing is written; after new links, new checks or a renewed honest assessment it is made again', async () => {
    t.put('S', { honestAssessment: honestOf(GOOD), linkAssessment: linksOf() });
    await renew();
    expect([await renew({ now: () => NOW + 5 }), writes(), row().reviewPriority.priority]).toEqual(['unchanged', 1, 'normal']);
    for (const [change, priority] of [[{ linkAssessment: { ...BLOCKED_LINK, at: LATER } }, 'high'], [{ linkAssessment: linksOf({ at: '2026-12-26T11:30:00.000Z' }) }, 'normal'], [{ honestAssessment: honestOf(BAD, { renewedAt: LATER }) }, 'high']]) {
      t.put('S', { ...row(), ...change });
      expect([await renew(), row().reviewPriority.priority]).toEqual(['recorded', priority]);
    }
    expect(row().reviewPriority.madeFrom.checks).toEqual({ version: 'seller-honest-v2', at: AT, renewedAt: LATER });
    // the same result from another assessment names the new one
    t.put('S', { ...row(), linkAssessment: linksOf({ at: '2026-12-26T11:45:00.000Z' }) });
    expect([await renew(), row().reviewPriority.madeFrom.links.at]).toEqual(['recorded', '2026-12-26T11:45:00.000Z']);
  });
  it('without an honest assessment there is none, also with links; without links it says so', async () => {
    expect(await renew()).toBe('seller_missing');
    for (const honestAssessment of [undefined, null, 'x', []]) { t.put('S', { honestAssessment, linkAssessment: BLOCKED_LINK }); expect(await renew()).toBe('no_assessment'); }
    expect(writes()).toBe(0);
    for (const linkAssessment of [undefined, null, 'x', linksOf({ status: 'unavailable', at: AT })]) {
      t.put('S', { honestAssessment: honestOf(GOOD), linkAssessment });
      expect(await renew()).toBe('recorded');
      expect(row().reviewPriority).toMatchObject({ priority: 'normal', notes: ['unread_links'] });
    }
  });
  it('an assessment that changes between reading and writing is read again, and the other writer keeps its field', async () => {
    t.put('S', { honestAssessment: honestOf(GOOD), linkAssessment: linksOf() });
    let turn = 0;
    const db = { ...t.db, run: async (...a) => { if (turn++ === 0) t.put('S', { ...row(), status: 'BLOCKED', linkAssessment: { ...BLOCKED_LINK, at: LATER } }); return t.db.run(...a); } };
    expect(await renew({ db })).toBe('recorded');
    expect(row()).toMatchObject({ status: 'BLOCKED', linkAssessment: { at: LATER }, reviewPriority: { priority: 'high', madeFrom: { links: { at: LATER } } } });
    expect(turn).toBe(2);
  });
  it('also an honest assessment that changes in between', async () => {
    t.put('S', { honestAssessment: honestOf(GOOD), linkAssessment: linksOf() });
    let turn = 0;
    const db = { ...t.db, run: async (...a) => { if (turn++ === 0) t.put('S', { ...row(), honestAssessment: honestOf(BAD, { renewedAt: LATER }) }); return t.db.run(...a); } };
    expect(await renew({ db })).toBe('recorded');
    expect([turn, row().reviewPriority.priority, row().reviewPriority.madeFrom.checks.renewedAt]).toEqual([2, 'high', LATER]);
  });
  it('a priority that was stored in between is not overwritten unseen', async () => {
    t.put('S', { honestAssessment: honestOf(GOOD), linkAssessment: linksOf() });
    const other = { version: 'seller-priority-v2', priority: 'low' };
    const db = { ...t.db, run: async (...a) => { t.put('S', { ...row(), reviewPriority: other }); return t.db.run(...a); } };
    await expect(renew({ db })).rejects.toMatchObject({ code: 'other_version' });
    expect(row().reviewPriority).toEqual(other);
  });
  it('a stored time that is none is repaired; with an assessment whose time is none nothing is stored', async () => {
    t.put('S', { honestAssessment: honestOf(GOOD), linkAssessment: linksOf() });
    await renew();
    const good = row().reviewPriority;
    for (const at of ['x', '', '2026-13-45T00:00:00.000Z', null, 7]) {
      t.put('S', { ...row(), reviewPriority: { ...good, at } });
      expect([at, await renew(), row().reviewPriority]).toEqual([at, 'recorded', good]);
    }
    for (const change of [{ honestAssessment: honestOf(GOOD, { at: 'x' }) }, { honestAssessment: honestOf(GOOD, { renewedAt: 'x' }) }, { linkAssessment: linksOf({ at: 'x' }) }]) {
      t.put('S', { honestAssessment: honestOf(GOOD), linkAssessment: linksOf(), ...change });
      await expect(renew()).rejects.toMatchObject({ code: 'time_unreadable' });
      expect(row()).not.toHaveProperty('reviewPriority');
    }
  });
  it('an older computation never replaces a newer one, whichever writes first', async () => {
    t.put('S', { honestAssessment: honestOf(GOOD), linkAssessment: linksOf() });
    let release;
    const slow = renew({ db: { ...t.db, run: async (...a) => { await new Promise(r => { release ??= r; if (release !== r) r(); }); return t.db.run(...a); } } });
    await new Promise(r => setTimeout(r, 5));
    t.put('S', { ...row(), linkAssessment: { ...BLOCKED_LINK, at: LATER } });
    expect(await renew({ now: () => NOW + 1000 })).toBe('recorded');
    const newer = row().reviewPriority;
    release();
    expect(await slow).toBe('unchanged');
    expect(row().reviewPriority).toEqual(newer);
  });
  it('gives up with a code when the row never holds still', async () => {
    t.put('S', { honestAssessment: honestOf(GOOD) });
    await expect(renew({ db: { ...t.db, run: async () => ({ changes: 0 }) } })).rejects.toMatchObject({ code: 'assessment_changed' });
  });
  it('a priority of other rules is left alone; one that is damaged is made again', async () => {
    const other = { version: 'seller-priority-v2', priority: 'low' };
    t.put('S', { honestAssessment: honestOf(GOOD), reviewPriority: other });
    await expect(renew()).rejects.toMatchObject({ code: 'other_version' });
    expect(row().reviewPriority).toEqual(other);
    for (const reviewPriority of ['x', {}, [], 7]) { t.put('S', { honestAssessment: honestOf(GOOD), reviewPriority }); expect(await renew()).toBe('recorded'); }
  });
  it('not without the right points, and only on Postgres', async () => {
    t.put('S', { honestAssessment: honestOf(BAD) });
    await expect(renew({ points: pointsFault })).rejects.toMatchObject({ code: 'points_changed' });
    await expect(renew({ isPostgres: () => false })).rejects.toMatchObject({ code: 'not_postgres' });
    expect(row()).not.toHaveProperty('reviewPriority');
  });
});

describe('recordReviewPriority, beside a process', () => {
  it('waits until both assessments are stored, also when that failed', async () => {
    t.put('S', {});
    const honest = new Promise(r => setTimeout(() => { t.put('S', { ...row(), honestAssessment: honestOf(BAD) }); r(); }, 10));
    await recordReviewPriority(run({ after: [Promise.reject(new Error('x')), honest, undefined] }));
    expect(row().reviewPriority.priority).toBe('high');
    expect(warn).not.toHaveBeenCalled();
  });
  it('never rejects and logs a code only', async () => {
    t.put('S', { honestAssessment: honestOf(BAD) });
    const secret = Object.assign(new Error('Key (918273645)'), { code: 'Key (918273645)' });
    for (const [over, code] of [[{ db: { ...t.db, run: async () => { throw secret; } } }, 'failed'], [{ points: pointsFault }, 'points_changed'], [{ isPostgres: () => false }, 'not_postgres'], [{ db: undefined }, 'failed']]) {
      warn.mockClear();
      await recordReviewPriority(run(over));
      expect(warn.mock.calls).toEqual([['[ReviewPriority] not recorded:', code]]);
    }
    await recordReviewPriority();
    expect(row()).not.toHaveProperty('reviewPriority');
  });
  it('one that hangs is given up and writes nothing afterwards', async () => {
    t.put('S', { honestAssessment: honestOf(BAD) });
    await recordReviewPriority(run({ limitMs: 20, db: { ...t.db, getById: async (...a) => { await new Promise(r => setTimeout(r, 50)); return t.db.getById(...a); } } }));
    expect(warn.mock.calls).toEqual([['[ReviewPriority] not recorded:', 'timeout']]);
    await new Promise(r => setTimeout(r, 60));
    expect(row()).not.toHaveProperty('reviewPriority');
  });
});
