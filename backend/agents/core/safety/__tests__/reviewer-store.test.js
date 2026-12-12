import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'crypto';
import { ReviewerStore, normalizeReviewer, REVIEWER_ID_RE } from '../governance/reviewer-store.js';
import { fakeQueryDb } from './helpers/fake-query-db.js';

const make = () => {
  const db = fakeQueryDb({ unique: { safety_reviewers: ['tokenSha256'] } });
  const audit = { record: vi.fn(async () => null) };
  let n = 0;
  const store = new ReviewerStore({ getDb: () => db, audit, now: () => '2026-12-12T00:00:00.000Z', tokenFn: () => `tok-${++n}-${'x'.repeat(40)}` });
  return { db, audit, store };
};

describe('ReviewerStore (plan e ruling 8)', () => {
  it('adds a reviewer, stores only the sha256 of the token and returns the token once', async () => {
    const { db, store, audit } = make();
    const { reviewer, token } = await store.add({ reviewerId: 'alice', actor: 'controller' });
    expect(reviewer).toEqual({ reviewerId: 'alice', active: true, createdAt: '2026-12-12T00:00:00.000Z', createdBy: 'controller', deactivatedAt: null });
    const row = db.tables.get('safety_reviewers').get('alice').data;
    expect(row.tokenSha256).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(token);
    expect(audit.record).toHaveBeenCalledWith({ type: 'reviewer.added', actor: 'controller', subject: { kind: 'reviewer', id: 'alice' }, summary: {} });
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(token);
  });

  it('resolves active tokens only; rejects unknown, short and deactivated tokens; validates ids', async () => {
    const { store } = make();
    const { token } = await store.add({ reviewerId: 'bob', actor: 'c' });
    expect(await store.resolve(token)).toMatchObject({ reviewerId: 'bob', active: true });
    expect(await store.resolve('tok-999-' + 'x'.repeat(40))).toBe(null);
    expect(await store.resolve('short')).toBe(null);
    expect(await store.resolve(undefined)).toBe(null);
    await store.deactivate('bob', { actor: 'c' });
    expect(await store.resolve(token)).toBe(null);
    await expect(store.add({ reviewerId: 'Bad Id', actor: 'c' })).rejects.toThrow(/reviewer id/);
    await expect(store.add({ reviewerId: 'bob', actor: 'c' })).rejects.toThrow(/exists/);
    await expect(store.add({ reviewerId: 'carol' })).rejects.toThrow(/actor/);
    expect(REVIEWER_ID_RE.test('alice.k-2')).toBe(true);
    expect(normalizeReviewer('  Alice ')).toBe('alice');
  });

  it('normalizes reviewer ids with NFKC, whitespace collapse and case folding (preflight F3)', () => {
    expect(normalizeReviewer('ａｌｉｃｅ ')).toBe('alice');
    expect(normalizeReviewer('Alice   Smith')).toBe('alice smith');
    expect(normalizeReviewer(null)).toBe('');
  });

  it('lists reviewers without hashes and never leaks the hash or token through add/deactivate views', async () => {
    const { store } = make();
    await store.add({ reviewerId: 'zed', actor: 'c' });
    await store.add({ reviewerId: 'amy', actor: 'c' });
    const list = await store.list();
    expect(list.map(r => r.reviewerId)).toEqual(['amy', 'zed']);
    expect(JSON.stringify(list)).not.toContain('tokenSha256');
    const d = await store.deactivate('zed', { actor: 'c' });
    expect(d).toEqual({ reviewerId: 'zed', active: false, createdAt: '2026-12-12T00:00:00.000Z', createdBy: 'c', deactivatedAt: '2026-12-12T00:00:00.000Z' });
    await expect(store.deactivate('nobody', { actor: 'c' })).rejects.toThrow(/not found/);
  });

  it('generates tokens of at least 32 random bytes by default', async () => {
    const db = fakeQueryDb({ unique: { safety_reviewers: ['tokenSha256'] } });
    const store = new ReviewerStore({ getDb: () => db });
    const { token } = await store.add({ reviewerId: 'dave', actor: 'c' });
    expect(Buffer.from(token, 'base64url').length).toBeGreaterThanOrEqual(32);
  });
});
