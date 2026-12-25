// plan K1 Task 12 (R10, R11, R13): the controller CLI — help and dry-run need nothing; every refusal is a code and happens
// before any write or request; reserved and floor seeds are refused; secrets never reach the output; a run that cannot be
// scored does not exit 0.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { main, parseOptions, USAGE } from '../simulator/cli.js';
import { TRAINING_SEEDS } from '../simulator/seed-rules.js';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { startOfflineGateway, EVAL_ADMIN_TOKEN, EVAL_REVIEWER_TOKENS } from '../../../evaluation/kya/replay.js';

const KEY = 'ab'.repeat(32);
const ENV = { KYA_HASH_KEY: KEY, DB_BACKEND: 'postgres', SAFETY_ADMIN_TOKEN: EVAL_ADMIN_TOKEN };
const NOW = Date.parse('2026-12-21T12:00:30.000Z');
const run = async (argv, { env = ENV, deps = null, now = () => NOW } = {}) => { const out = []; const err = []; const code = await main(argv, { env, out: (m) => out.push(m), err: (m) => err.push(m), now, deps }); return { code, out: out.join('\n'), err: err.join('\n') }; };
const deps = (over = {}) => ({ initializeDb: async () => {}, getDbBackendType: () => 'postgres', getDbOps: () => ({ count: async () => 0 }), fetchImpl: async () => ({ json: async () => ({ data: { ingress: { enabled: false } } }) }), sleep: async () => {}, ...over });
const dir = mkdtempSync(path.join(tmpdir(), 'kyacli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name, text) => { const f = path.join(dir, name); writeFileSync(f, text, { mode: 0o600 }); return f; };
const TOKENS = `${file('a', `${EVAL_REVIEWER_TOKENS[0]}\n`)},${file('b', `${EVAL_REVIEWER_TOKENS[1]}\n`)}`;

describe('kya:simulate CLI', () => {
  it('--help and --dry-run touch nothing', async () => {
    expect((await run(['--help'])).out).toMatch(/Usage: npm run kya:simulate/);
    const d = await run(['--seed', '9311', '--dry-run'], { env: {} });
    expect(d.code).toBe(0);
    expect(JSON.parse(d.out)).toMatchObject({ runId: 'KSIM-9311_20261221T1200', dryRun: true });
  });
  it('refuses reserved and floor seeds, a missing reviewer pair, unknown flags', async () => {
    expect((await run(['--seed', '3201', '--dry-run'])).err).toBe('seed_reserved_for_k2_k4');
    expect((await run(['--seed', '3104', '--dry-run'])).err).toBe('seed_reserved_for_k2_k4');
    expect((await run(['--seed', '3013', '--dry-run'])).err).toBe('seed_floor_offline_only');
    expect((await run(['--seed', '3030'])).err).toMatch(/--reviewer-tokens needs two files/);
    expect((await run(['--seed', '3030', '--reviewer-tokens', '/a,/a'])).err).toMatch(/--reviewer-tokens needs two files/);
    expect((await run(['--seed', '3030', '--bogus'])).code).toBe(1);
    expect(() => parseOptions({ cleanup: 'bad id' })).toThrow(/needs a run id/);
  });
  it('N23: speed 1-30; numbers are plain digits (an empty seed is not seed 0)', async () => {
    expect(USAGE).toContain('(1-30, default 10)');
    for (const speed of ['0', '31', '60', '', '1.5', '1e1']) expect((await run(['--seed', '9311', '--dry-run', '--speed', speed])).err, speed).toBe('--speed must be an integer 1-30');
    for (const speed of ['1', '30']) expect((await run(['--seed', '9311', '--dry-run', '--speed', speed])).code).toBe(0);
    for (const seed of ['', ' ', '0x10', '1e3', '-1', '10000']) expect((await run(['--seed', seed, '--dry-run'])).err, seed).toBe('--seed must be an integer 0-9999');
  });
  it('a usage error does not repeat what was typed: a stray argument may be a token', async () => {
    for (const argv of [['--seed', '9311', EVAL_REVIEWER_TOKENS[0]], ['--seed', '9311', `--reviewer-tokens=${EVAL_REVIEWER_TOKENS[0]}`]]) {
      const r = await run(argv);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/see --help/);
      expect(r.out + r.err).not.toContain(EVAL_REVIEWER_TOKENS[0]);
    }
  });
  it('refuses without KYA_HASH_KEY, on a non-Postgres db, without migration 030, and when the ingress is off — codes only', async () => {
    const args = ['--seed', '3030', '--reviewer-tokens', TOKENS];
    expect((await run(args, { env: {} })).err).toBe('refused: hash_key_missing');
    expect((await run(args, { deps: deps({ getDbBackendType: () => 'sqlite' }) })).err).toBe('refused: db_backend_not_postgres');
    const missing = deps({ getDbOps: () => ({ count: async () => { throw Object.assign(new Error('relation "kya_requests" does not exist'), { code: '42P01' }); } }) });
    expect((await run(args, { deps: missing })).err).toBe('refused: migration_030_missing');
    const off = await run(args, { deps: deps() });
    expect(off.err).toMatch(/^refused: ingress_disabled/);
    expect(off.out + off.err).not.toContain(KEY);
  });
  it('refuses before the database factory is called when DB_BACKEND is not postgres (the factory would create a SQLite file)', async () => {
    let calls = 0;
    const d = deps({ initializeDb: async () => { calls++; } });
    for (const DB_BACKEND of [undefined, '', 'sqlite']) {
      for (const argv of [['--seed', '9311', '--reviewer-tokens', TOKENS], ['--status', 'KSIM-1_20261221T1200'], ['--cleanup', 'KSIM-1_20261221T1200']]) {
        const r = await run(argv, { deps: d, env: { ...ENV, DB_BACKEND } });
        expect([r.code, r.err]).toEqual([1, 'refused: db_backend_not_postgres']);
      }
    }
    expect(calls).toBe(0);
  });
  it('signs for the origin the gateway verifies (resolveIngressOrigin), and refuses one it cannot use', async () => {
    const asked = [];
    const d = deps({ fetchImpl: async (url) => { asked.push(url); return { json: async () => null }; } });
    const args = ['--seed', '9311', '--reviewer-tokens', TOKENS];
    await run(args, { deps: d, env: { ...ENV, KYA_INGRESS_ORIGIN: 'http://LOCALHOST:3001' } });
    expect(asked).toEqual(['http://localhost:3001/api/kya/status']);
    expect((await run(args, { deps: d, env: { ...ENV, KYA_INGRESS_ORIGIN: 'localhost:3001/x' } })).err).toBe('refused: config_invalid:origin');
    expect(asked).toHaveLength(1);
  });
  it('refuses without Redis behind the ingress, an admin token or two usable, different reviewer tokens', async () => {
    const env = ENV;
    let asked = 0;
    const up = (available = true) => deps({ fetchImpl: async () => { asked++; return { json: async () => ({ data: { ingress: { enabled: true }, replayStore: { available } } }) }; } });
    const go = async (tokens, e = env, d = up()) => (await run(['--seed', '9311', '--reviewer-tokens', tokens], { env: e, deps: d })).err;
    expect(await go(TOKENS, env, up(false))).toMatch(/^refused: replay_store_unavailable/);
    expect(asked).toBe(1);
    expect(await go(TOKENS, { ...ENV, SAFETY_ADMIN_TOKEN: undefined })).toBe('refused: admin_token_missing');
    expect(await go('/nonexistent/a,/nonexistent/b')).toBe('refused: reviewer_token_unreadable');
    expect(await go(`${file('empty', '\n')},${file('b2', EVAL_REVIEWER_TOKENS[1])}`)).toBe('refused: reviewer_token_invalid');
    expect(await go(`${file('c1', EVAL_REVIEWER_TOKENS[0])},${file('c2', EVAL_REVIEWER_TOKENS[0])}`)).toBe('refused: reviewer_tokens_identical');
    expect(asked).toBe(1);   // the tokens are checked before the gateway is asked
  });
  it('refuses a gateway that ignores the run header: its rows would be real and could never be cleaned up', async () => {
    for (const verifier of [{ simRunTags: false }, {}, undefined]) {
      const asked = [];
      const db = { count: async () => 0, query: async () => { throw new Error('nothing may be read or written'); } };
      const d = deps({ getDbOps: () => db, fetchImpl: async (url) => { asked.push(url); return { json: async () => ({ data: { ingress: { enabled: true }, replayStore: { available: true }, verifier } }) }; } });
      const r = await run(['--seed', '9311', '--reviewer-tokens', TOKENS], { deps: d });
      expect([r.code, r.out]).toEqual([1, '']);
      expect(r.err).toMatch(/^refused: run_tags_off \(/);
      expect(asked).toEqual(['http://localhost:3001/api/kya/status']);
    }
    expect(USAGE).toContain('KYA_SIM_RUN_TAGS=true');
  });
  it.each(['KSIM-3030_20261221T1200', 'KSIM-3031_20261221T1200', 'KSIM-3032_20261221T1200'])('--cleanup counts, then deletes; the kept run %s needs --include-kept; --status only counts', async (kept) => {
    const db = fakeQueryDb();
    await db.insert('kya_operators', 'operator_id', 'o', { operatorId: 'o', runId: kept, simulated: true });
    const d = deps({ getDbOps: () => db });
    const refused = await run(['--cleanup', kept], { deps: d });
    expect([refused.code, refused.err, refused.out]).toEqual([1, 'run_kept', '']);
    const status = await run(['--status', kept], { deps: d });
    expect(JSON.parse(status.out)).toMatchObject({ runId: kept, rows: { kya_operators: 1, kya_requests: 0 } });
    expect(db.tables.get('kya_operators').size).toBe(1);
    const r = await run(['--cleanup', kept, '--include-kept'], { deps: d });
    const lines = r.out.split('\n').map(l => JSON.parse(l));
    expect(r.code).toBe(0);
    expect(lines[0].rows.kya_operators).toBe(1);
    expect(lines[1].deleted.kya_operators).toBe(1);
    expect(db.tables.get('kya_operators').size).toBe(0);
    for (const argv of [['--cleanup', ''], ['--cleanup', 'KSIM-'], ['--cleanup', kept, '--seed', '1'], ['--status', kept, '--include-kept'], ['--seed', '9311', '--dry-run', '--include-kept']]) expect((await run(argv, { deps: d })).code, argv.join(' ')).toBe(1);
  });
});

describe('--cleanup with Neo4j as the graph backend', () => {
  it('Neo4j does not answer: the rows are deleted, exit 1, and the message says what is left', async () => {
    vi.stubEnv('GRAPH_BACKEND', 'neo4j'); vi.doMock('../../../graph/neo4j-client.js', () => ({ getNeo4jDriver: () => null }));
    try {
      const runId = 'KSIM-1_20261221T1200'; const db = fakeQueryDb(); await db.insert('kya_operators', 'operator_id', 'o', { operatorId: 'o', runId, simulated: true });
      const r = await run(['--cleanup', runId], { deps: deps({ getDbOps: () => db }) });
      expect([r.code, r.err, db.tables.get('kya_operators').size]).toEqual([1, 'failed: graph_nodes_left', 0]);
    } finally { vi.unstubAllEnvs(); vi.doUnmock('../../../graph/neo4j-client.js'); }
  });
});

describe('kya:simulate CLI, a whole run against an in-process gateway on a virtual clock', () => {
  let virtual; let gateway;
  const now = () => virtual;
  const env = () => ({ ...ENV, KYA_INGRESS_ORIGIN: gateway.origin });
  // the gateway reports its replay store as the real one does; everything else is what it answers
  const d = () => deps({ getDbOps: () => gateway.db, fetchImpl: fetch, sleep: async (ms) => { virtual += ms; } });
  const args = (seed) => ['--seed', String(seed), '--minutes', '10', '--speed', '30', '--reviewer-tokens', TOKENS];
  beforeAll(async () => { virtual = NOW; gateway = await startOfflineGateway({ clock: now, secret: KEY }); });
  afterAll(() => gateway.close());

  it('plays the plan, writes the labels, exits 0, prints no secret; the same run id is refused', async () => {
    const first = await run(args(9312), { env: env(), deps: d(), now });
    expect(first.err).toBe('');
    expect(first.code).toBe(0);
    const [plan, result] = first.out.split('\n').map(l => JSON.parse(l));
    expect(result).toMatchObject({ runId: plan.runId, problems: {}, floorHeld: true, allExpected: true, acceptedAttacks: 0, verifiedLate: {}, benign: { verifiedRate: 1 }, analyst: { failed: 0 }, labels: gateway.db.tables.get('kya_ground_truth').size });
    expect(result.verdicts.refused).toBe(2);
    expect([...gateway.db.tables.get('kya_ground_truth').values()].some(r => 'k2' in r.data)).toBe(false);   // a K1 run is stored as before K2
    for (const secret of [KEY, EVAL_ADMIN_TOKEN, ...EVAL_REVIEWER_TOKENS, 'PRIVATE KEY']) expect(first.out + first.err).not.toContain(secret);
    virtual = NOW;
    expect((await run(args(9312), { env: env(), deps: d(), now })).err).toMatch(/^refused: run_exists/);
  }, 30000);
  it('a run whose reviews fail or whose steps are late says run_incomplete and exits 1', async () => {
    virtual = NOW + 600000;
    const wrong = ['--seed', '9313', '--minutes', '10', '--speed', '30', '--reviewer-tokens', `${file('w1', 'not-a-reviewer-token-1')},${file('w2', 'not-a-reviewer-token-2')}`];
    const r = await run(wrong, { env: env(), deps: d(), now });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^run_incomplete: .*analyst_review_failed=\d/);
    virtual = NOW + 1200000;
    const slow = await run(args(9314), { env: env(), deps: { ...d(), sleep: async (ms) => { virtual += ms + 900; } }, now });
    expect(slow.code).toBe(1);
    expect(slow.err).toMatch(/^run_incomplete: .*lag_exceeded=\d/);
    expect(JSON.parse(slow.out.split('\n')[1]).maxLagMs).toBeGreaterThanOrEqual(900);
  }, 30000);
});

describe('the training seeds of kya-risk-v1', () => {
  it('4001-4080 are refused for a run, and nothing beside them', () => {
    expect(TRAINING_SEEDS).toEqual({ from: 4001, to: 4080 });
    for (const seed of ['4001', '4040', '4080']) expect(() => parseOptions({ seed, 'dry-run': true }), seed).toThrow('seed_reserved_for_k2_k4');
    for (const seed of ['4000', '4081']) expect(parseOptions({ seed, 'dry-run': true }).seed).toBe(Number(seed));
    expect(USAGE).toContain('4001-4080');
  });
});
