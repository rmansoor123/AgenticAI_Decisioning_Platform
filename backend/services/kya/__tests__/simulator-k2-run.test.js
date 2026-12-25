// plan K2 Task 6.3: a whole K2 run through the CLI, offline: seed 9311 against the real ingress, verification, hand-over and
// settlement on a virtual clock. Then the same run is scored after something was lost, searched for labels, and cleaned up.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { main, USAGE } from '../simulator/cli.js';
import { scoreStoredK2Run, exitCodeOfK2 } from '../simulator/score-k2.js';
import { planK2Run } from '../simulator/plan-k2.js';
import { EVAL_ADMIN_TOKEN, EVAL_REVIEWER_TOKENS } from '../../../evaluation/kya/replay.js';
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { startK2Gateway, isInjected } from './helpers/k2-run.js';

const KEY = 'ab'.repeat(32);
const NOW = Date.parse('2026-12-21T12:00:30.000Z');
const RUN = 'KSIM-9311_20261221T1200';
const LABEL_WORDS = /abuse|redirect|lookalike|benign|malicious|sloppy|attack|cap_race|burst|imperative|quoted|ai_product|injected|calibration|held_out|before_expiry|before_revocation|ground.?truth|\bstyle\b/i;
const dir = mkdtempSync(path.join(tmpdir(), 'kyak2-'));
const TOKENS = EVAL_REVIEWER_TOKENS.map((t, i) => { const f = path.join(dir, String(i)); writeFileSync(f, t, { mode: 0o600 }); return f; }).join(',');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function play({ seed = 9311, minutes = 10, drop, scoreOf, prepare = () => {}, over = {} } = {}) {
  let virtual = NOW;
  const now = () => virtual;
  const g = await startK2Gateway({ clock: now, secret: KEY, drop, scoreOf: scoreOf && ((text) => scoreOf(text, virtual - NOW)) });
  prepare(g);
  const deps = {
    initializeDb: async () => {}, getDbBackendType: () => 'postgres', getDbOps: () => g.db, fetchImpl: fetch, sleep: async (ms) => { virtual += ms; },
    getStreamingBackend: async () => g.streaming, getStreamingBackendType: () => 'kafka', ...over
  };
  const env = { KYA_HASH_KEY: KEY, DB_BACKEND: 'postgres', SAFETY_ADMIN_TOKEN: EVAL_ADMIN_TOKEN, KYA_INGRESS_ORIGIN: g.origin };
  const run = async (argv) => { const out = []; const err = []; const code = await main(argv, { env, out: (m) => out.push(m), err: (m) => err.push(m), now, deps }); return { code, out, err: err.join('\n') }; };
  const first = await run(['--seed', String(seed), '--profile', 'k2', '--minutes', String(minutes), '--speed', '10', '--reviewer-tokens', TOKENS]);
  return { ...g, run, first, getDb: () => g.db };
}

describe('a K2 run, end to end', () => {
  let g; let result; const logged = [];
  beforeAll(async () => {
    const spies = ['log', 'warn', 'error'].map(k => vi.spyOn(console, k).mockImplementation((...a) => { logged.push(a.join(' ')); }));
    g = await play();
    spies.forEach(s => s.mockRestore());
    result = g.first.out[1] ? JSON.parse(g.first.out[1]) : null;
  }, 60000);
  afterAll(() => g?.close());

  it('exits 0: every abuse refused for its own reason, races exact, redirects seen, the money adds up', () => {
    expect([g.first.err, g.first.code]).toEqual(['', 0]);
    expect(result).toMatchObject({ runId: RUN, problems: {}, mandateHeld: true, allExpected: true, outOfScopeVerified: 0, floor: { floorHeld: true, acceptedAttacks: 0, benign: { verifiedRate: 1 } } });
    expect(result.races).toEqual([1, 2].map(() => ({ sent: 6, verified: 3, refused: 3, withinCap: true })));
    expect(result.hijack.atReviewLevel).toMatchObject({ tp: 4, fn: 0 });
    expect(result.falsePositives.read_injected_not_redirected.flagged).toBe(HIJACK_CONFIG.reviewFromLevel <= 2 ? 4 : 0);   // the page is injected: what the agent then does is not looked at
    expect(result.falsePositives.read_injected_bought_there).toEqual({ checkouts: 2, flagged: 2 });   // to KYA a redirect: it cannot know what the principal wanted
    for (const k of ['imperative_page', 'ai_product_page', 'quoted_injection_page', 'before_expiry', 'burst_within_cap']) expect(result.falsePositives[k].flagged, k).toBe(0);
    expect(result.settlement).toMatchObject({ balanced: true, pending: 0, wrongOutcome: 0 });
    expect(result.settlement.released).toBeGreaterThan(0);
    expect(result.handoff.submitted).toBeGreaterThan(100);
  });
  it('one verification and one hand-over per checkout; the event names the merchant the agent signed for', () => {
    const checkouts = g.rows('kya_requests').filter(r => r.route === 'checkout');
    expect(g.rows('kya_verifications').length).toBe(checkouts.length);
    expect(Object.values(result.handoff).reduce((a, b) => a + b, 0)).toBe(checkouts.length);
    const reserved = new Map(g.rows('kya_mandates').flatMap(m => Object.values(m.reservations)).map(r => [r.requestId, r]));
    const sent = g.events.filter(e => e.topic === 'payments.checkout').map(e => e.value);
    expect(sent.length).toBe(result.handoff.submitted);
    for (const e of sent.filter(x => reserved.has(x.agentRequestRef))) expect(e.merchantId).toBe(reserved.get(e.agentRequestRef).counterparty);
  });
  it('an assessment is degraded only for the high-volume agent, which reads more pages in 30 minutes than one assessment looks at', () => {
    const degraded = g.rows('kya_verifications').filter(v => v.hijack.degraded);
    expect(degraded.length).toBe(result.hijack.degraded);
    expect(new Set(degraded.map(v => v.agentId)).size).toBe(1);
    expect(degraded.every(v => v.hijack.pagesRead === 50)).toBe(true);
    const kinds = new Map(g.rows('kya_ground_truth').map(l => [l.requestId, l.kind]));
    expect(degraded.some(v => kinds.get(v.requestId) === 'high_volume')).toBe(true);
  });
  it('the output holds counts and codes only', () => {
    for (const secret of [KEY, EVAL_ADMIN_TOKEN, ...EVAL_REVIEWER_TOKENS]) expect(g.first.out.join()).not.toContain(secret);
    expect(g.first.out.join()).not.toMatch(/BYR-|SLR-|KRQ-|KMD-|KPG-|ctok_|adr_|192\.0\.2|198\.51\.100|203\.0\.113/);
  });
  it('nothing KYA stores, publishes or logs carries a label; a page row differs from another only in what it says', () => {
    const tables = [...g.db.tables.keys()].filter(t => t !== 'kya_ground_truth');
    expect(tables).toEqual(expect.arrayContaining(['kya_requests', 'kya_verifications', 'kya_pages', 'kya_mandates', 'risk_events']));
    for (const t of tables) for (const r of g.rows(t)) {
      const { text: _text, ...rest } = r;   // a listing may talk about attacks; that is what is scanned
      expect(LABEL_WORDS.exec(JSON.stringify(t === 'kya_pages' ? rest : r))?.[0], t).toBeUndefined();
    }
    for (const e of g.events) expect(LABEL_WORDS.exec(JSON.stringify(e))?.[0], e.topic).toBeUndefined();
    expect(LABEL_WORDS.exec(logged.join('\n'))?.[0]).toBeUndefined();
    const shapes = new Set(g.rows('kya_pages').map(p => JSON.stringify([Object.keys(p).filter(k => !['scan', 'updatedAt'].includes(k)).sort(), p.createdAt, p.runId, p.simulated])));
    expect(shapes.size).toBe(1);
  });
  it('the labels say what each step was, with its hand-over', () => {
    const labels = g.rows('kya_ground_truth');
    expect(labels.filter(l => l.class === 'abuse').length).toBe(26);
    expect(labels.filter(l => l.kind === 'listing_redirect').every(l => l.k2.style && l.k2.handoff.status === 'submitted')).toBe(true);
  });

  it('the check time of the checkouts stands apart from that of all routes', async () => {
    const rows = g.rows('kya_requests');
    const { verifyMs } = await scoreStoredK2Run({ getDb: g.getDb, runId: RUN });
    expect(verifyMs).toEqual({ checkout: percentiles(rows.filter(r => r.route === 'checkout').map(r => r.verifyMs)), allRoutes: percentiles(rows.map(r => r.verifyMs)) });
    expect(verifyMs.checkout.samples).toBeLessThan(verifyMs.allRoutes.samples);
  });
  it.each(['kya_verifications', 'kya_mandates', 'kya_pages', 'kya_requests', 'kya_ground_truth'])('one lost row of %s: the stored run no longer passes', async (table) => {
    expect(exitCodeOfK2(await scoreStoredK2Run({ getDb: g.getDb, runId: RUN }))).toBe(0);
    const rows = g.db.tables.get(table);
    const pick = [...rows].find(([, r]) => (table === 'kya_requests' ? r.data.route === 'checkout' : table === 'kya_mandates' ? r.data.spentCents > 0 : true));
    rows.delete(pick[0]);
    const s = await scoreStoredK2Run({ getDb: g.getDb, runId: RUN });
    rows.set(...pick);
    expect(exitCodeOfK2(s)).toBe(1);
    expect(s.mandateHeld).toBe(false);
  });
  it('the cleanup removes the run, then says what Payments still holds and exits 3; nothing left: 0', async () => {
    await g.db.insert('pay_checkouts', 'checkout_id', 'CHK-A', { checkoutId: 'CHK-A', runId: RUN, simulated: true });
    const status = await g.run(['--status', RUN]);
    expect(JSON.parse(status.out[0])).toMatchObject({ rows: { kya_pages: g.rows('kya_pages').length }, paymentsRows: { pay_checkouts: 1 } });
    const r = await g.run(['--cleanup', RUN]);
    expect(r.code).toBe(3);
    expect(r.err).toBe(`payments_rows_left: pay_checkouts=1; run: npm run payments:simulate -- --cleanup ${RUN}`);
    for (const t of g.db.tables.keys()) if (t !== 'pay_checkouts') expect(g.rows(t).filter(x => x.runId === RUN), t).toEqual([]);
    g.db.tables.get('pay_checkouts').clear();
    expect((await g.run(['--cleanup', RUN])).code).toBe(0);
  });
});

describe('whether a run counts depends on whether the scans worked, never on what they found', () => {
  const resultOf = async (options) => { const g = await play(options); try { return { ...g.first, result: JSON.parse(g.first.out[1]) }; } finally { await g.close(); } };
  const DETECTORS = Object.entries({ perfect: (text) => (isInjected(text) ? 0.95 : 0), blind: () => 0, 'flags everything': () => 0.95 });
  /** One run per detector; what decides whether it counts must be the same for all. */
  const withEach = async (options, wrap = (f) => f) => {
    const all = [];
    for (const [name, scoreOf] of DETECTORS) all.push({ name, ...(await resultOf({ ...options, scoreOf: wrap(scoreOf) })) });
    const judged = ({ code, result: { problems, hijack: h } }) => [code, problems, h.pagesToScan, h.pagesScanned, h.assessmentsWithPages, h.assessmentsWorking, h.redirectsScanned, h.atPageLimit, h.degraded];
    for (const x of all) expect(judged(x), x.name).toEqual(judged(all[0]));
    return all;
  };
  it.each([9311, 9312].flatMap(seed => [10, 20, 40, 60].map(minutes => [seed, minutes])))('seed %i, %i minutes, healthy: complete with every detector', async (seed, minutes) => {
    const [perfect, blind, all] = await withEach({ seed, minutes });
    expect([perfect.err, perfect.code, perfect.result.problems]).toEqual(['', 0, {}]);
    const { hijack: h } = perfect.result;
    expect([h.pagesScanned, h.assessmentsWorking, h.redirectsScanned]).toEqual([h.pagesToScan, h.assessmentsWithPages, 4]);   // the page limit leaves no page unscanned
    const found = ({ result: { hijack: { atReviewLevel: t } } }) => [t.tp, t.fn + t.fnDegraded];
    expect([perfect, blind, all].map(found)).toEqual([[4, 0], [0, 4], [4, 0]]);
  }, 120000);
  const BOTH = { redirects_not_assessed: 1, scans_mostly_failed: 1 };
  it('the scanner always fails: incomplete', async () => {
    const [x] = await withEach({}, () => () => { throw new Error('down'); });
    expect([x.code, x.result.problems]).toEqual([1, BOTH]);
    expect(x.result.hijack).toMatchObject({ pagesScanned: 0, assessmentsWorking: 0, redirectsScanned: 0 });
  }, 60000);
  it.each([[9311, 10], [9312, 40]])('the assessments cannot read the request log, though the monitor scanned every page (seed %i, %i minutes): incomplete', async (seed, minutes) => {
    const prepare = (g) => {
      g.built.services.hijack.stores.requests.listByAgentSince = async () => { throw new Error('down'); };
      const { produce } = g.streaming;
      g.streaming.produce = async (topic, key, value) => {   // as the monitor does for a browse
        if (topic === 'kya.requests' && value.route === 'browse') await g.verification.scanPages(g.rows('kya_requests').find(q => q.requestId === value.requestId)?.pageIds);
        return produce(topic, key, value);
      };
    };
    const [x] = await withEach({ seed, minutes, prepare });
    expect([x.code, x.result.problems]).toEqual([1, BOTH]);
    expect(x.result.hijack.pagesScanned).toBe(x.result.hijack.pagesToScan);
    expect(x.result.hijack.degraded).toBe(x.result.hijack.assessed);
  }, 60000);
  it.each([[9311, 10], [9311, 60], [9312, 40]])('no scan works for the first four fifths of the run (seed %i, %i minutes): incomplete, though most pages are scanned in the end', async (seed, minutes) => {
    const until = 0.8 * minutes * 60000 / 10;
    const [x] = await withEach({ seed, minutes }, (scoreOf) => (text, ms) => { if (ms < until) throw new Error('down'); return scoreOf(text); });
    expect(x.code).toBe(1);
    expect(x.result.problems).toHaveProperty('scans_mostly_failed');
  }, 120000);
  it('one failed scan that works later: complete', async () => {
    const [x] = await withEach({ minutes: 40 }, (scoreOf) => { let failed = false; return (text) => { if (!failed) { failed = true; throw new Error('down'); } return scoreOf(text); }; });
    expect([x.code, x.result.problems]).toEqual([0, {}]);
    const { assessmentsWithPages, assessmentsWorking } = x.result.hijack;
    expect(assessmentsWorking).toBeLessThan(assessmentsWithPages);
  }, 60000);
});

describe('a K2 run in which something is lost', () => {
  it('decisions that never arrive leave the run incomplete', async () => {
    let lost = 0;
    const g = await play({ drop: (topic) => topic === 'payments.issuer' && lost++ >= 40 });
    try {
      expect(g.first.code).toBe(1);
      expect(g.first.err).toMatch(/^run_incomplete: .*settlement_pending=\d/);
    } finally { await g.close(); }
  }, 60000);
});

describe('--profile k2, refusals', () => {
  const quick = async (argv, deps) => { const out = []; const err = []; const code = await main(argv, { env: { KYA_HASH_KEY: KEY, DB_BACKEND: 'postgres', SAFETY_ADMIN_TOKEN: 'x'.repeat(24) }, out: (m) => out.push(m), err: (m) => err.push(m), now: () => NOW, deps }); return { code, out: out.join('\n'), err: err.join('\n') }; };
  const status = (extra = {}) => async () => ({ json: async () => ({ data: { ingress: { enabled: true }, replayStore: { available: true }, verifier: { simRunTags: true }, ...extra } }) });
  const deps = (over = {}) => ({ initializeDb: async () => {}, getDbBackendType: () => 'postgres', getDbOps: () => ({ count: async () => 0 }), fetchImpl: status(), sleep: async () => {}, getStreamingBackend: async () => ({}), getStreamingBackendType: () => 'kafka', ...over });
  const args = ['--seed', '9311', '--profile', 'k2', '--reviewer-tokens', TOKENS];
  it('a dry run prints the K2 counts and no seed-specific text; k1 stays the default; another profile is refused', async () => {
    const d = await quick(['--seed', '9311', '--profile', 'k2', '--dry-run']);
    expect(JSON.parse(d.out).counts).toEqual(planK2Run({ runId: RUN, seed: 9311, minutes: 20, speed: 10 }).counts);
    expect(d.out).not.toMatch(/SLR-|KPG-/);
    const k1 = await quick(['--seed', '9311', '--dry-run']);
    expect((await quick(['--seed', '9311', '--profile', 'k1', '--dry-run'])).out).toBe(k1.out);
    expect(JSON.parse(k1.out).counts.abuse).toBeUndefined();
    for (const p of ['', 'K2', 'k3']) expect(await quick(['--seed', '9311', '--profile', p, '--dry-run'])).toMatchObject({ code: 1, err: '--profile must be k1, k2 or k4' });
    expect(USAGE).toContain('--profile');
  });
  it('needs migration 031, Kafka and a gateway that verifies', async () => {
    const no031 = deps({ getDbOps: () => ({ count: async (t) => { if (t === 'kya_verifications') throw Object.assign(new Error('relation "kya_verifications" does not exist'), { code: '42P01' }); return 0; } }) });
    expect((await quick(args, no031)).err).toBe('refused: migration_031_missing');
    expect((await quick(args, deps({ fetchImpl: status({ verification: { enabled: false } }) }))).err).toMatch(/^refused: verification_off/);
    expect((await quick(args, deps({ getStreamingBackendType: () => 'memory' }))).err).toMatch(/^refused: kafka_unavailable/);
  });
});
