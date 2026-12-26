// seller plan S3 Task 4: the list of the sellers that wait for a person; the questions run on SQLite here and on Postgres in the controller's script.
import { describe, it, expect } from 'vitest';
import { pointsNow } from '../points.js';
import { reviewOf } from '../review.js';
import { MAX_WAITING, sellersToReview } from '../review-list.js';
import { sqliteDb } from '../../links/__tests__/helpers/sqlite-db.js';
import { BAD, BLOCKED_LINK, contradicted, DETAILS, GOOD, honestOf, honestWithAnswers, KEY, LATER, linksOf, waitingDb } from './helpers.js';

const rowOf = (id, honest = null, links = linksOf(), more = {}) => {
  const seller = { honestAssessment: honest, linkAssessment: links };
  const made = reviewOf(seller, pointsNow());
  return { seller_id: id, created_at: new Date('2026-12-01T00:00:00Z'), business_name: `Shop ${id}`, simulated_mark: null, stated: null, honest, links, priority: made && { ...made, at: '2026-12-26T12:00:00.000Z' }, ...more };
};
const list = (rows, over = {}) => sellersToReview({ db: waitingDb(rows), isPostgres: () => true, ...over });
const places = ({ sellers }) => sellers.toSorted((a, b) => a.place - b.place).map(s => `${s.sellerId}:${s.group}`);

describe('sellersToReview', () => {
  it('by priority: the heavier first, a tie by sign-up, and not assessed as a group of its own before low', async () => {
    const low = { points: () => ({ ...pointsNow(), limits: { high: 4, low: -3 } }) };
    const confirmed = honestOf(GOOD); confirmed.checks = confirmed.checks.map(c => (c.check === 'ip' ? { ...c, outcome: 'confirmed', reason: 'no_anonymous_network', basis: 'provider', source: 'test', checkedAt: '2026-12-26T10:00:00.000Z' } : c));
    const lowRow = rowOf('LOW', confirmed);
    lowRow.priority = { ...reviewOf({ honestAssessment: confirmed, linkAssessment: lowRow.links }, low.points()), at: '2026-12-26T12:00:00.000Z' };
    expect(lowRow.priority.priority).toBe('low');
    const got = await list([lowRow, rowOf('OLD'), rowOf('N1', honestOf(GOOD)), rowOf('H1', honestOf([BAD[0], BAD[2]])), rowOf('H2', honestOf(BAD), BLOCKED_LINK), rowOf('N2', honestOf(GOOD))], low);
    expect(got.sellers.map(s => s.sellerId)).toEqual(['LOW', 'OLD', 'N1', 'H1', 'H2', 'N2']);
    expect(places(got)).toEqual(['H2:high', 'H1:high', 'N1:normal', 'N2:normal', 'OLD:none', 'LOW:low']);
  });
  it('a possible match on a sanctions list stands before all others, whatever the points are', async () => {
    const got = await list([rowOf('H', honestOf(BAD), BLOCKED_LINK), rowOf('S2', honestOf([...GOOD, contradicted('sanctions', 'list_match')])), rowOf('S1', honestOf([...BAD, contradicted('sanctions', 'list_match')])), rowOf('N', honestOf(GOOD))]);
    expect(places(got)).toEqual(['S1:high', 'S2:high', 'H:high', 'N:normal']);
  });
  it('only those under review, by the time of sign-up and not by id; those whose evaluation failed are counted', async () => {
    const t = sqliteDb({ migrated: false });
    t.sqlite.exec('ALTER TABLE sellers ADD COLUMN created_at TEXT');
    for (const [id, status, day] of [['A', 'UNDER_REVIEW', 3], ['B', 'EVALUATION_FAILED', 1], ['C', 'UNDER_REVIEW', 2], ['D', 'ACTIVE', 1], ['F', 'UNDER_REVIEW', 1], ['E', 'UNDER_REVIEW', 1], ['G', 'EVALUATION_FAILED', 4]]) {
      t.sqlite.prepare('INSERT INTO sellers VALUES (?, ?, ?)').run(id, JSON.stringify({ status }), `2026-12-0${day}T00:00:00.000Z`);
    }
    const got = await sellersToReview({ db: t.db, isPostgres: () => true });
    t.sqlite.close();
    expect([got.sellers.map(s => s.sellerId), got.sellers[0].signedUpAt, got.evaluationFailed]).toEqual([['E', 'F', 'C', 'A'], '2026-12-01T00:00:00.000Z', 2]);
  });
  it('shows the two weightiest reasons and only the notes that matter here', async () => {
    const { sellers: [a, b] } = await list([rowOf('A', honestOf([...BAD, contradicted('sanctions', 'list_match')]), null, { simulated_mark: true }), rowOf('B', honestOf([]))]);
    expect(a).toEqual({ sellerId: 'A', businessName: 'Shop A', signedUpAt: '2026-12-01T00:00:00.000Z', simulated: true, state: 'current', renewed: [], older: [], group: 'high', notes: ['sanctions_match_first'], reasons: ['bank_mismatch', 'email_disposable'], place: 1 });
    expect(b).toMatchObject({ group: 'normal', notes: ['too_little_known'], reasons: [] });
  });
  it('one that is unreadable, or without points, is in the group without a priority; one from older data says so', async () => {
    const bad = rowOf('A', honestOf(BAD));
    const { sellers } = await list([{ ...bad, priority: { ...bad.priority, priority: 'low' } }, { ...bad, seller_id: 'B', links: linksOf({ at: '2026-12-26T11:00:00.000Z' }) }]);
    expect(sellers.map(s => [s.group, s.state])).toEqual([['none', 'unreadable'], ['high', 'outdated']]);
    expect((await list([bad], { points: () => { throw new Error('x'); } })).sellers[0]).toMatchObject({ group: 'none', state: 'unavailable' });
  });
  it('tells an answer about older details from the same query', async () => {
    const t = sqliteDb({ migrated: false });
    t.sqlite.exec("ALTER TABLE sellers ADD COLUMN created_at TEXT DEFAULT '2026-12-01T00:00:00.000Z'");
    const add = (id, honestAssessment, change = {}, linkAssessment = linksOf()) => {
      const data = { ...DETAILS, status: 'UNDER_REVIEW', honestAssessment, linkAssessment };
      t.sqlite.prepare('INSERT INTO sellers (seller_id, data) VALUES (?, ?)').run(id, JSON.stringify({ ...data, sellerId: id, reviewPriority: { ...reviewOf(data, pointsNow()), at: '2026-12-26T12:00:00.000Z' }, ...change }));
    };
    const answered = (id) => honestWithAnswers([contradicted('bank', 'mismatch')], { about: { ...DETAILS, sellerId: id } });
    add('A', answered('A')); add('B', answered('B'), { accountNumber: '918273645' }); add('C', honestOf(GOOD), { accountNumber: '918273645' });
    add('D', honestOf(GOOD), {}, linksOf({ at: LATER, different: { bankAccount: 2 } }));
    const ask = (key) => sellersToReview({ db: t.db, isPostgres: () => true, key });
    const got = await ask(KEY);
    expect(got.sellers.map(s => [s.sellerId, s.state, s.older])).toEqual([['A', 'current', []], ['B', 'outdated', ['answer_dropped']], ['C', 'current', []], ['D', 'outdated', ['checks_before_change']]]);
    expect(JSON.stringify(got)).not.toMatch(/918273645|Ann Invented|slv_/);
    expect(t.log).toHaveLength(2);
    expect((await ask(null)).sellers.map(s => s.state)).toEqual(['outdated', 'outdated', 'current', 'outdated']);
    t.sqlite.close();
  });
  it('odd names and dates are none; more than the limit is told', async () => {
    const { sellers: [s] } = await list([rowOf('A', null, null, { business_name: ' ', created_at: 'x' })]);
    expect([s.businessName, s.signedUpAt]).toEqual([null, null]);
    const many = await list(Array.from({ length: MAX_WAITING + 5 }, (_, i) => rowOf(`S${i}`, null, null)));
    expect([many.sellers.length, many.more]).toEqual([MAX_WAITING, true]);
    expect(await list([])).toEqual({ sellers: [], more: false, evaluationFailed: 0 });
  });
  it('an answer that is not that of the question, or another database, is refused', async () => {
    for (const rows of [null, 'x', [null], [{ seller_id: 'A', data: {} }]]) await expect(list(rows)).rejects.toMatchObject({ code: 'not_the_query' });
    for (const failed of [null, 'x', -1, '']) await expect(list([], { db: waitingDb([], failed) })).rejects.toMatchObject({ code: 'not_the_query' });
    await expect(list([], { isPostgres: () => false })).rejects.toMatchObject({ code: 'not_postgres' });
  });
});
