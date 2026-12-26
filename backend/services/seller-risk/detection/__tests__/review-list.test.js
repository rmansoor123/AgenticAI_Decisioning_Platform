// seller plan S3 Task 4: the list of the sellers that wait for a person; the question itself is tried in the controller's script on Postgres.
import { describe, it, expect } from 'vitest';
import { pointsNow } from '../points.js';
import { reviewOf } from '../review.js';
import { MAX_WAITING, sellersToReview } from '../review-list.js';
import { BAD, BLOCKED_LINK, contradicted, GOOD, honestOf, linksOf } from './helpers.js';

const rowOf = (id, honest = null, links = linksOf(), more = {}) => {
  const seller = { honestAssessment: honest, linkAssessment: links };
  const made = reviewOf(seller, pointsNow());
  return { seller_id: id, created_at: new Date('2026-12-01T00:00:00Z'), business_name: `Shop ${id}`, simulated_mark: null, honest, links, priority: made && { ...made, at: '2026-12-26T12:00:00.000Z' }, ...more };
};
const list = (rows, over = {}) => sellersToReview({ db: { raw: async (_sql, [limit]) => (Array.isArray(rows) ? rows.slice(0, limit) : rows) }, isPostgres: () => true, ...over });
const places = ({ sellers }) => sellers.toSorted((a, b) => a.place - b.place).map(s => `${s.sellerId}:${s.group}`);

describe('sellersToReview', () => {
  it('by priority: the heavier first, a tie as they came, and not assessed as a group of its own before low', async () => {
    const low = { points: () => ({ ...pointsNow(), limits: { high: 4, low: -3 } }) };
    const confirmed = honestOf(GOOD); confirmed.checks = confirmed.checks.map(c => (c.check === 'ip' ? { ...c, outcome: 'confirmed', reason: 'no_anonymous_network', basis: 'provider', source: 'test', checkedAt: '2026-12-26T10:00:00.000Z' } : c));
    const lowRow = rowOf('LOW', confirmed);
    lowRow.priority = { ...reviewOf({ honestAssessment: confirmed, linkAssessment: lowRow.links }, low.points()), at: '2026-12-26T12:00:00.000Z' };
    expect(lowRow.priority.priority).toBe('low');
    const got = await list([lowRow, rowOf('OLD'), rowOf('N1', honestOf(GOOD)), rowOf('H1', honestOf([BAD[0], BAD[2]])), rowOf('H2', honestOf(BAD), BLOCKED_LINK), rowOf('N2', honestOf(GOOD))], low);
    expect(got.sellers.map(s => s.sellerId)).toEqual(['LOW', 'OLD', 'N1', 'H1', 'H2', 'N2']);
    expect(places(got)).toEqual(['H2:high', 'H1:high', 'N1:normal', 'N2:normal', 'OLD:none', 'LOW:low']);
  });
  it('shows the two weightiest reasons and only the notes that matter here', async () => {
    const { sellers: [a, b] } = await list([rowOf('A', honestOf([...BAD, contradicted('sanctions', 'list_match')]), null, { simulated_mark: true }), rowOf('B', honestOf([]))]);
    expect(a).toEqual({ sellerId: 'A', businessName: 'Shop A', appliedAt: '2026-12-01T00:00:00.000Z', simulated: true, state: 'current', group: 'high', notes: ['sanctions_match_first'], reasons: ['bank_mismatch', 'email_disposable'], place: 1 });
    expect(b).toMatchObject({ group: 'normal', notes: ['too_little_known'], reasons: [] });
  });
  it('one that is unreadable, or without points, is in the group without a priority; one from older data says so', async () => {
    const bad = rowOf('A', honestOf(BAD));
    const { sellers } = await list([{ ...bad, priority: { ...bad.priority, priority: 'low' } }, { ...bad, seller_id: 'B', links: linksOf({ at: '2026-12-26T11:00:00.000Z' }) }]);
    expect(sellers.map(s => [s.group, s.state])).toEqual([['none', 'unreadable'], ['high', 'outdated']]);
    expect((await list([bad], { points: () => { throw new Error('x'); } })).sellers[0]).toMatchObject({ group: 'none', state: 'unavailable' });
  });
  it('odd names and dates are none; more than the limit is told', async () => {
    const { sellers: [s] } = await list([rowOf('A', null, null, { business_name: ' ', created_at: 'x' })]);
    expect([s.businessName, s.appliedAt]).toEqual([null, null]);
    const many = await list(Array.from({ length: MAX_WAITING + 5 }, (_, i) => rowOf(`S${i}`, null, null)));
    expect([many.sellers.length, many.more]).toEqual([MAX_WAITING, true]);
    expect(await list([])).toEqual({ sellers: [], more: false });
  });
  it('an answer that is not that of the question, or another database, is refused', async () => {
    for (const rows of [null, 'x', [null], [{ seller_id: 'A', data: {} }]]) await expect(list(rows)).rejects.toMatchObject({ code: 'not_the_query' });
    await expect(list([], { isPostgres: () => false })).rejects.toMatchObject({ code: 'not_postgres' });
  });
});
