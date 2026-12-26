// seller verification Task 3: the command of the operator. No provider and no database: SQLite and invented answers.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { idLines, runVerifyCli, USAGE } from '../cli.js';
import { sellerDb } from './helpers/seller-db.js';

const KEY = 'ab'.repeat(32), LINK = 'https://verify.stripe.com/start/invented';
const TEST = Object.freeze({ PAYMENTS_HASH_KEY: KEY, SELLER_VERIFY_IDENTITY: 'stripe', SELLER_VERIFY_STRIPE_KEY: 'sk_test_invented0001', SELLER_VERIFY_STRIPE_WEBHOOK_SECRET: 'whsec_invented0001' });
const LIVE = Object.freeze({ ...TEST, SELLER_VERIFY_STRIPE_KEY: 'sk_live_invented0001', SELLER_VERIFY_LIVE: 'true' });
const START = ['--start', 'SLR-1', '--check', 'identity'];
let t, lines, links, opened, fetch, logged;
beforeEach(() => {
  t = sellerDb();
  t.put('SLR-1', { name: 'Ann Invented', businessName: 'Invented Crates Ltd', documentNumber: 'P94837201', routingNumber: '110000000', accountNumber: '1111222233' });
  lines = []; links = []; opened = 0; logged = [];
  fetch = vi.fn(async (_url, { method, body }) => new Response(JSON.stringify({ id: 'vs_invented0001', livemode: true, status: 'processing', url: LINK, ...(method === 'POST' && { client_reference_id: new URLSearchParams(body).get('client_reference_id') }) })));
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation((...a) => { logged.push(a.join(' ')); });
});
afterEach(() => vi.restoreAllMocks());
const run = (argv, over = {}) => { lines = []; links = []; return runVerifyCli({ argv, env: LIVE, initDb: async () => { opened++; }, isPostgres: () => true, getDb: () => t.db, fetch, log: (l) => lines.push(l), printLink: (l) => links.push(l), isTerminal: true, ...over }); };
const text = () => lines.join('\n');

describe('usage', () => {
  it.each([[[]], [['--start', 'SLR-1']], [['--start']], [['--start', '--check', 'identity']], [['--start', 'SLR-1', '--check', 'tax']], [['--status', '--refresh']], [['--status', '--yes']], [['--refresh', '--check', 'bank']],
    [[...START, '--yess']], [['x']], [[...START, '--start', 'SLR-2']]])('%j: help and 2, no database', async (argv) => {
    expect(await run(argv)).toBe(2);
    expect([lines, opened]).toEqual([[USAGE], 0]);
  });
  it('--help is 0, and the package has the command', async () => {
    expect(await run(['--help'])).toBe(0);
    expect(JSON.parse(readFileSync(new URL('../../../../../package.json', import.meta.url), 'utf8')).scripts['seller:verify']).toBe('node backend/services/seller-risk/verification/cli.js');
  });
});

describe('--status', () => {
  it('says what is on, test or live, and what waits; never a key, seller or reference', async () => {
    await run([...START, '--yes']);
    expect(await run(['--status'])).toBe(0);
    expect(text()).toMatch(/identity: on, stripe, live keys/);
    expect(text()).toMatch(/bank: off \(not_configured\)/);
    expect(text()).toMatch(/started today: 1 of 20/);
    expect(text()).toMatch(/open: 1, of these over: 0/);
    expect(text()).toMatch(/not yet in the assessment: 0/);
    expect(text()).not.toMatch(/sk_|whsec|SLR-1|vs_|abab/);
    await run(['--status'], { env: TEST });
    expect(text()).toMatch(/identity: on, stripe, test keys: its answers never confirm/);
  });
  it('shows a missing key as an error of the setup, and still what waits', async () => {
    expect(await run(['--status'], { env: { ...LIVE, PAYMENTS_HASH_KEY: '' } })).toBe(1);
    expect(text()).toMatch(/setup error: hash_key_missing/);
    expect(text()).toMatch(/open: 0/);
  });
  it('with nothing configured it is only off', async () => {
    expect(await run(['--status'], { env: {} })).toBe(0);
    expect(text()).toMatch(/identity: off \(not_configured\)/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('says that the migration is missing, or that the database is not Postgres', async () => {
    const none = sellerDb({ migrated: false });
    expect(await run(['--status'], { getDb: () => none.db })).toBe(1);
    expect(text()).toMatch(/migration_035_missing/);
    expect(await run(['--status'], { isPostgres: () => false })).toBe(1);
    expect(text()).toMatch(/not_postgres/);
  });
});

describe('--status names the sellers whose answer is not in the assessment', () => {
  const HONEST = { version: 'seller-honest-v1', at: '2026-12-25T12:00:00.000Z', claims: { isCompany: true }, checks: [], duplicates: {} };
  const SELLER = { name: 'Ann Invented', businessName: 'Invented Crates Ltd', documentNumber: 'P94837201', honestAssessment: HONEST };
  const verified = () => fetch.mockImplementation(async (_u, { method, body }) => new Response(JSON.stringify({ id: 'vs_invented0001', livemode: true, url: LINK, status: 'verified', verified_outputs: { first_name: 'Ann', last_name: 'Invented' }, ...(method === 'POST' && { client_reference_id: new URLSearchParams(body).get('client_reference_id') }) })));
  it('not told, overwritten since, and nobody when all is well', async () => {
    t.put('SLR-1', SELLER); verified();
    await run([...START, '--yes']);
    t.hooks.onRenew = () => { throw new Error('x'); };
    await run(['--refresh']);
    await run(['--status']);
    expect(text()).toMatch(/answered, not yet in the assessment: 1\n {2}SLR-1/);
    t.hooks.onRenew = null;
    await run(['--refresh']); await run(['--status']);
    expect(text()).not.toMatch(/SLR-1|due/);
    t.put('SLR-1', SELLER);
    const before = structuredClone(t.sellers.get('SLR-1'));
    await run(['--status']);
    expect(text()).toMatch(/told, but missing in the assessment: 1\n {2}SLR-1/);
    expect(text()).toMatch(/due: run --refresh/);
    expect(t.sellers.get('SLR-1')).toEqual(before);
    // one that cannot be looked at is named as well
    t.hooks.sellersDown = true;
    await run(['--status']);
    expect(text()).toMatch(/told, but missing in the assessment: 1\n {2}SLR-1/);
  });
  it('without a key it cannot be told', async () => {
    await run(['--status'], { env: { ...LIVE, PAYMENTS_HASH_KEY: '' } });
    expect(text()).toMatch(/told, but missing in the assessment: not known without the key/);
  });
  it('an id cannot write to the terminal, and a long list is cut', async () => {
    const shown = idLines([`A\u001b[2J`, ...Array.from({ length: 60 }, (_, i) => `SLR-${i}`)]);
    expect(shown[0]).toBe('  "A\\u001b[2J"');
    expect([shown.length, shown.at(-1)]).toEqual([51, '  and 11 more']);
    expect(idLines(['A', 'A'])).toEqual(['  A']);
  });
});

describe('--start', () => {
  it('without --yes says what is sent, to whom and that it costs money, and starts nothing', async () => {
    expect(await run(START)).toBe(0);
    expect(text()).toMatch(/stripe/);
    expect(text()).toMatch(/costs money/);
    expect(text()).toMatch(/random reference/);
    expect(text()).toMatch(/--yes/);
    expect([fetch.mock.calls.length, t.rows().length, links]).toEqual([0, 0, []]);
    expect(await run(['--start', 'SLR-9', '--check', 'identity'])).toBe(1);
    expect(text()).toMatch(/seller_missing/);
  });
  it('with --yes prints the link once, on the terminal only, and stores and logs it nowhere', async () => {
    expect(await run([...START, '--yes'])).toBe(0);
    expect(links).toEqual([LINK]);
    expect(JSON.stringify([lines, logged, t.rows(), t.log])).not.toContain(LINK);
    expect(await run([...START, '--yes'])).toBe(1);
    expect([links, text()]).toEqual([[], expect.stringContaining('open_request')]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('no terminal: refused before anything is paid for, unless --print-link is given', async () => {
    expect(await run([...START, '--yes'], { isTerminal: false })).toBe(1);
    expect([fetch.mock.calls.length, t.rows().length, links]).toEqual([0, 0, []]);
    expect(text()).toMatch(/--print-link/);
    expect(await run([...START, '--yes', '--print-link'], { isTerminal: false })).toBe(0);
    expect(links).toEqual([LINK]);
  });
  it('a missing key is an error of the setup', async () => {
    expect(await run([...START, '--yes'], { env: { ...LIVE, PAYMENTS_HASH_KEY: 'x' } })).toBe(1);
    expect(text()).toMatch(/setup error: hash_key_invalid/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('--refresh', () => {
  it('asks and gives numbers', async () => {
    await run([...START, '--yes']);
    expect(await run(['--refresh'])).toBe(0);
    expect(text()).toMatch(/pending 1/);
    fetch.mockImplementation(async () => { throw new Error('ann'); });
    expect(await run(['--refresh'])).toBe(1);
    expect(text()).toMatch(/retry 1/);
    expect(text()).toMatch(/restored 0, unrestored 0/);
  });
  it('without a key it says so and ends with 1, and asks nobody', async () => {
    await run([...START, '--yes']);
    const asked = fetch.mock.calls.length;
    for (const [PAYMENTS_HASH_KEY, reason] of [['', 'hash_key_missing'], ['x', 'hash_key_invalid']]) {
      expect(await run(['--refresh'], { env: { ...LIVE, PAYMENTS_HASH_KEY } })).toBe(1);
      expect(text()).toContain(`setup error: ${reason}`);
    }
    expect(fetch.mock.calls.length).toBe(asked);
    expect(t.rows()[0].state).toBe('open');
  });
  it('a failing database is a code without its words', async () => {
    t.state.down = true;
    expect(await run(['--refresh'])).toBe(1);
    expect(text()).toMatch(/query_failed/);
    expect(text()).not.toMatch(/invented/);
  });
});
