import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { mkdtempSync, readFileSync, statSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { requireReviewer } from '../api/reviewer-auth.js';
import { runReviewersCli, USAGE } from '../governance/reviewers-cli.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

describe('requireReviewer', () => {
  let server; let base; let store;
  beforeAll(async () => {
    const app = express();
    app.get('/x', requireReviewer({ getStore: () => store }), (req, res) => res.json({ reviewer: req.reviewer }));
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server.close());
  const call = (token) => fetch(`${base}/x`, { headers: token ? { 'X-Safety-Reviewer-Token': token } : {} });

  it('401 without or with an invalid token, sets req.reviewer for a valid one, 503 without the table or a store', async () => {
    store = { resolve: vi.fn(async (t) => (t === 'good-token' ? { reviewerId: 'alice', active: true } : null)) };
    expect((await call()).status).toBe(401);
    expect((await call('bad')).status).toBe(401);
    expect(await (await call('good-token')).json()).toEqual({ reviewer: { reviewerId: 'alice', active: true } });
    store = { resolve: async () => { throw Object.assign(new Error('relation "safety_reviewers" does not exist'), { code: '42P01' }); } };
    expect((await call('good-token')).status).toBe(503);
    store = null;
    expect((await call('good-token')).status).toBe(503);
  });
});

describe('reviewers CLI', () => {
  const env = () => {
    const db = fakeQueryDb({ unique: { safety_reviewers: ['tokenSha256'], safety_audit_log: ['seq', 'prevHash'] }, appendOnly: ['safety_audit_log'] });
    const lines = [];
    return { db, lines, deps: { initDb: vi.fn(async () => {}), backendType: () => 'postgres', getDb: () => db, log: (l) => lines.push(l) } };
  };

  it('--help prints usage without touching the database; unknown flags and commands are refused', async () => {
    const { deps, lines } = env();
    expect(await runReviewersCli({ argv: ['node', 'cli', '--help'], ...deps })).toBe(0);
    expect(lines[0]).toBe(USAGE);
    expect(deps.initDb).not.toHaveBeenCalled();
    await expect(runReviewersCli({ argv: ['node', 'cli', '--bogus', 'x'], ...deps })).rejects.toThrow(/unknown flag/);
    await expect(runReviewersCli({ argv: ['node', 'cli', '--command', 'drop'], ...deps })).rejects.toThrow(/--command/);
  });

  it('add writes the token to a new 0600 file, never prints it, audits reviewer.added; list and deactivate work', async () => {
    const { deps, lines, db } = env();
    const out = path.join(mkdtempSync(path.join(tmpdir(), 'rev-')), 'alice.token');
    expect(await runReviewersCli({ argv: ['node', 'cli', '--command', 'add', '--id', 'alice', '--out', out, '--actor', 'controller'], ...deps })).toBe(0);
    const token = readFileSync(out, 'utf8').trim();
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(lines.join('\n')).not.toContain(token);
    expect([...db.tables.get('safety_audit_log').values()].map(r => r.data.type)).toEqual(['reviewer.added']);
    await expect(runReviewersCli({ argv: ['node', 'cli', '--command', 'add', '--id', 'bob', '--out', out], ...deps })).rejects.toThrow(/already exists/);
    expect(await runReviewersCli({ argv: ['node', 'cli', '--command', 'list'], ...deps })).toBe(0);
    expect(lines.some(l => /alice\s+active/.test(l))).toBe(true);
    expect(await runReviewersCli({ argv: ['node', 'cli', '--command', 'deactivate', '--id', 'alice', '--actor', 'controller'], ...deps })).toBe(0);
    expect([...db.tables.get('safety_audit_log').values()].map(r => r.data.type)).toEqual(['reviewer.added', 'reviewer.deactivated']);
  });

  it('removes the token file when the database insert fails, and refuses off Postgres', async () => {
    const { deps } = env();
    const out = path.join(mkdtempSync(path.join(tmpdir(), 'rev-')), 'x.token');
    const failing = { ...deps, getDb: () => ({ count: async () => 0, getById: async () => null, insert: async () => { throw new Error('db down'); }, query: async () => [] }) };
    await expect(runReviewersCli({ argv: ['node', 'cli', '--command', 'add', '--id', 'xavier', '--out', out], ...failing })).rejects.toThrow(/db down/);
    expect(existsSync(out)).toBe(false);
    await expect(runReviewersCli({ argv: ['node', 'cli', '--command', 'list'], ...deps, backendType: () => 'sqlite' })).rejects.toThrow(/postgres/);
  });
});
