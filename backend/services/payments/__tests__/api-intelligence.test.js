// Plan P4 rulings 14, 28 (R8): admin routes show key prefixes only; open routes carry counts, codes and stored reports only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { mkdtempSync, writeFileSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsIntelligenceRouter, keyPrefix } from '../intelligence/api.js';
import { summarizeIntelligence } from '../intelligence/overview.js';
import { readReport, BENCHMARK_REPORT_FILES, INTELLIGENCE_REPORT_FILES, REPORT_MAX_BYTES, BENCHMARK_HELD_OUT_SEEDS, REPORTS_DIR } from '../intelligence/benchmark-reports.js';
import { PAY_BENCHMARK_SEEDS } from '../../../evaluation/payments/seeds.js';
import { CampaignStore } from '../campaigns/store.js';
import { campaignIdFor } from '../../../agents/core/payment-risk/campaign-ids.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { infraKeysOf, storedKeySource } from '../campaigns/keys.js';
import { CONFIGS } from '../../../evaluation/payments/benchmark.js';
import { HELD_OUT_REPORT, CALIBRATION_REPORT } from '../../../evaluation/payments/intelligence-eval.js';
import { reportPathFor } from '../../../evaluation/payments/benchmark.js';
import { TEST_KEY } from './helpers/events.js';

const hasher = createKeyedHasher(TEST_KEY);
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const co = (i) => ({ checkoutId: `CHK-API${i}`, eventId: `PCE-API${i}`, ts: '2026-12-10T11:00:00.000Z', runId: 'PSIM-A', simulated: true, buyerId: `BYR-API${'ABCDE'[i]}AAAAAA`, cardFingerprint: 'cfp_' + 'abcde'[i].repeat(32), deviceKey: 'dvk_' + 'abcde'[i].repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), bin: '990001', shippingHash: 'adr_' + 'd'.repeat(32) });
const NOTE = 'From general knowledge, not a repository source; the 2025 program replaced VDMP/VFMP. Verify against the current Visa rules before use.';
let base, server, db, id, dir, emptyDir;
const get = (p, token) => fetch(`${base}${p}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));
const adminRead = (req, res, next) => (req.get('X-Safety-Admin-Token') === 'ok' ? next() : res.status(401).json({ success: false, adminRequired: true }));
const missing029 = { query: async () => { throw Object.assign(new Error('relation "pay_campaigns" does not exist'), { code: '42P01' }); }, getById: async () => { throw Object.assign(new Error('relation "pay_campaigns" does not exist'), { code: '42P01' }); } };

beforeAll(async () => {
  db = fakeQueryDb();
  const rows = [0, 1, 2].map(co);
  for (const r of rows) await db.insert('pay_checkouts', 'checkout_id', r.checkoutId, r);
  const keys = rows.map(r => infraKeysOf(hasher, storedKeySource(r)));
  id = campaignIdFor(keys[0].shipping);
  await new CampaignStore({ getDb: () => db }).upsert({ campaignId: id, status: 'ACTIVE', version: 'pay-campaign-v1', keyId: hasher.keyId, members: keys.map(k => ({ key: k.account, runId: 'PSIM-A' })), infrastructure: [{ kind: 'shipping', key: keys[0].shipping }], seedKinds: ['shipping'], checkouts: rows.map(r => ({ checkoutId: r.checkoutId, runId: 'PSIM-A' })), firstSeenAt: '2026-12-10T11:00:00.000Z', lastSeenAt: '2026-12-10T11:00:00.000Z', detectedAt: '2026-12-10T11:05:00.000Z', updatedAt: '2026-12-10T11:05:00.000Z', simulated: true });
  dir = mkdtempSync(path.join(tmpdir(), 'pay-reports-'));
  emptyDir = path.join(dir, 'does-not-exist');
  writeFileSync(path.join(dir, 'pay-benchmark-rules-1801-1806.json'), JSON.stringify({ version: 'pay-benchmark-v1', config: 'rules', seeds: [1801], complete: true, frozen: { weightsVersion: 'pay-weights-v0' }, metrics: { falseDeclines: { count: 2, per1000: 1.5, usd: 100 }, detectionByPattern: { card_testing: { labels: 4, detected: 3, rate: 0.75 } } }, networkThresholds: [{ program: 'Visa Acquirer Monitoring Program (VAMP, 2025)', metric: 'dispute and fraud ratio', threshold: null, verification: 'unverified', note: NOTE }, { program: 'x', threshold: { rate: 0.009, count: 100 }, verification: 'unverified', note: 'leak BYR-ABCDEFGH' }], disclosures: ['simulated_data_only'], limitations: ['a'], secret: 'BYR-LEAK', extra: { checkoutId: 'CHK-LEAK' } }));
  writeFileSync(path.join(dir, 'pay-benchmark-all-1801-1806.json'), 'x'.repeat(600 * 1024));
  writeFileSync(path.join(dir, 'pay-benchmark-rules_no_campaign-1801-1806.json'), JSON.stringify({ version: 'pay-benchmark-v1', config: 'rules_no_campaign', seeds: [1806, 1805, 1804, 1803, 1802, 1801], complete: true, dataset: { buyers: 150, merchants: 20 } }));
  writeFileSync(path.join(dir, 'outside.json'), JSON.stringify({ version: 'v', config: 'rules_model', complete: true }));
  symlinkSync(path.join(dir, 'outside.json'), path.join(dir, 'pay-benchmark-rules_model-1801-1806.json'));
  writeFileSync(path.join(dir, 'pay-intelligence-held-out-1701-1706.json'), JSON.stringify({ version: 'pay-intelligence-eval-v1', seeds: [1701, 1702], heldOut: true, complete: true, modelSha256: 'a'.repeat(64), weightsVersion: 'pay-weights-v0', actionsVersion: 'pay-actions-v2', campaignConfigVersion: 'pay-campaign-v1', modelBands: { greyFrom: 10, highFrom: 71 }, checks: { vectorMismatches: 0, modelUnavailable: 0, bandMismatches: 0, campaignPostureMismatches: 0 }, dataset: { buyers: 150, merchants: 20, minutes: 60, historyDays: 14 }, labels: 69, model: { perPattern: { card_testing: { auc: 0.91, ap: 0.8 } }, byPersona: { household: { checkouts: 10, greyRate: 0.1 } } }, campaigns: { attack: 2, falseCampaigns: 1, perLabel: [{ pattern: 'card_testing', jaccard: 0.5 }] }, boost: { asConfigured: { benignBoostedByPersona: { gifter: { checkouts: 1, accounts: 1 } } } }, disclosures: ['simulated_data_only'], limitations: ['b'] }));
  const app = express();
  const rt = { intelligence: { hasher }, campaignsStatus: { enabled: true } };
  app.use('/api/payments/risk/intelligence', createPaymentsIntelligenceRouter({ getDb: () => db, getRuntime: () => rt, adminRead, now: () => NOW, reportsDir: { benchmark: dir, intelligence: dir } }));
  app.use('/off', createPaymentsIntelligenceRouter({ getDb: () => db, getRuntime: () => ({ intelligence: null }), adminRead, now: () => NOW, reportsDir: { benchmark: emptyDir, intelligence: emptyDir } }));
  app.use('/missing', createPaymentsIntelligenceRouter({ getDb: () => missing029, getRuntime: () => rt, adminRead, now: () => NOW, reportsDir: { benchmark: emptyDir, intelligence: emptyDir } }));
  // M3: pay_campaigns present, pay_checkouts (026) missing -> the graph answers 503 migrationRequired.
  const no026 = { query: (...a) => db.query(...a), getById: async (table, ...a) => { if (table === 'pay_checkouts') throw Object.assign(new Error('relation "pay_checkouts" does not exist'), { code: '42P01' }); return db.getById(table, ...a); } };
  app.use('/missing026', createPaymentsIntelligenceRouter({ getDb: () => no026, getRuntime: () => rt, adminRead, now: () => NOW, reportsDir: { benchmark: emptyDir, intelligence: emptyDir } }));
  server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise(r => server.close(r)));

const I = '/api/payments/risk/intelligence';

describe('admin campaign routes', () => {
  it('need the admin token', async () => {
    for (const p of ['/campaigns', `/campaigns/${id}`, `/campaigns/${id}/graph`]) expect((await get(I + p)).status).toBe(401);
  });
  it('list / detail / graph show 16-character key prefixes only, never a full key, a buyer id or a stored hash', async () => {
    const list = await get(`${I}/campaigns?hours=720`, 'ok');
    expect(list.body.data.campaigns[0]).toMatchObject({ campaignId: id, memberCount: 3, checkoutCount: 3, seedKinds: ['shipping'], status: 'ACTIVE' });
    expect(list.body.data.campaigns[0].infrastructure[0]).toEqual({ kind: 'shipping', prefix: expect.stringMatching(/^pis_[a-p]{12}$/) });
    const detail = await get(`${I}/campaigns/${id}`, 'ok');
    expect(detail.body.data.members).toHaveLength(3);
    for (const m of detail.body.data.members) expect(m).toMatch(/^pia_[a-p]{12}$/);
    expect(detail.body.data.checkoutIds).toEqual(['CHK-API0', 'CHK-API1', 'CHK-API2']);   // admin detail only
    const graph = await get(`${I}/campaigns/${id}/graph`, 'ok');
    expect(graph.body.data.links.length).toBe(3);
    expect(graph.body.data.nodes.filter(n => n.kind === 'account')).toHaveLength(3);
    const text = JSON.stringify([list.body, detail.body, graph.body]);
    expect(text).not.toMatch(/pi[acdibs]_[a-p]{13}/);
    expect(text).not.toMatch(/BYR-|cfp_|dvk_|ipk_|adr_|990001/);
    expect(keyPrefix('pis_' + 'a'.repeat(24))).toBe('pis_' + 'a'.repeat(12));
    expect(keyPrefix('BYR-ABCDEFGHIJKLMNOP')).toBeNull();
    expect(keyPrefix(null)).toBeNull();
  });
  it('filters by status and pages', async () => {
    expect((await get(`${I}/campaigns?hours=720&status=CLOSED`, 'ok')).body.data.campaigns).toEqual([]);
    expect((await get(`${I}/campaigns?hours=720&status=ACTIVE`, 'ok')).body.data.campaigns).toHaveLength(1);
    expect((await get(`${I}/campaigns?hours=720&offset=1`, 'ok')).body.data.campaigns).toEqual([]);
  });
  it('validates ids and query parameters; an unknown id is 404', async () => {
    expect((await get(`${I}/campaigns/PCX-1`, 'ok')).status).toBe(400);
    expect((await get(`${I}/campaigns?hours=99999`, 'ok')).status).toBe(400);
    expect((await get(`${I}/campaigns?status=open`, 'ok')).status).toBe(400);
    expect((await get(`${I}/campaigns?limit=201`, 'ok')).status).toBe(400);
    const bad = await get(`${I}/campaigns?status=<script>`, 'ok');
    expect(JSON.stringify(bad.body)).not.toContain('<script>');
    expect((await get(`${I}/campaigns/${'PCX-' + 'A'.repeat(16)}`, 'ok')).status).toBe(404);
    expect((await get(`${I}/campaigns/${'PCX-' + 'A'.repeat(16)}/graph`, 'ok')).status).toBe(404);
  });
  it('the graph answers 503 campaigns_off without the runtime hasher', async () => {
    const r = await get(`/off/campaigns/${id}/graph`, 'ok');
    expect(r.status).toBe(503);
    expect(r.body.error).toBe('campaigns_off');
  });
  it('a missing migration 029 answers 503 migrationRequired, never a 500', async () => {
    for (const p of ['/campaigns', `/campaigns/${id}`, `/campaigns/${id}/graph`]) {
      const r = await get(`/missing${p}`, 'ok');
      expect(r.status).toBe(503);
      expect(r.body).toMatchObject({ success: false, migrationRequired: true });
    }
  });
});

describe('graph without migration 026 (review M3)', () => {
  it('answers 503 migrationRequired, never a 500', async () => {
    const r = await get(`/missing026/campaigns/${id}/graph`, 'ok');
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ success: false, migrationRequired: true });
    expect(r.body.error).toMatch(/026/);
    expect((await get(`/missing026/campaigns/${id}`, 'ok')).status).toBe(200);   // the campaign itself was readable (positive control)
  });
});

describe('building the router touches no database (review M3: boot without 029)', () => {
  it('construction never calls getDb; open report routes answer without it', async () => {
    let calls = 0;
    const getDb = () => { calls++; throw new Error('no db at build'); };
    const app = express();
    expect(() => app.use('/nodb', createPaymentsIntelligenceRouter({ getDb, getRuntime: () => { throw new Error('no runtime'); }, adminRead, now: () => NOW, reportsDir: { benchmark: dir, intelligence: dir } }))).not.toThrow();
    expect(() => createPaymentsIntelligenceRouter({ getDb, getRuntime: () => null })).not.toThrow();   // defaults (real admin gate, REPORTS_DIR)
    expect(calls).toBe(0);
    const srv = await new Promise(r => { const s2 = app.listen(0, () => r(s2)); });
    try {
      const u = (p) => fetch(`http://127.0.0.1:${srv.address().port}/nodb${p}`).then(x => x.status);
      expect(await u('/benchmark/reports')).toBe(200);
      expect(await u('/benchmark/reports/rules')).toBe(200);
      expect(await u('/benchmark/reports/all')).toBe(404);
      expect(await u('/evaluation/reports')).toBe(200);
      expect(calls).toBe(0);
    } finally { srv.close(); }
  });
});

describe('report whitelist hardening (review M1)', () => {
  const probeDir = () => mkdtempSync(path.join(tmpdir(), 'pay-probe-'));
  const viaFile = (obj) => { const d = probeDir(); writeFileSync(path.join(d, 'r.json'), JSON.stringify(obj)); return readReport(d, 'r.json'); };
  const PIA = 'pia_' + 'a'.repeat(24);
  const CFP = 'cfp_' + 'b'.repeat(32);
  it('drops id- and hash-shaped object keys at any depth', () => {
    const r = viaFile({ version: 'pay-benchmark-v1', metrics: { [PIA]: 1, [CFP]: 2, ok: 3, nested: { ['dvk_' + 'c'.repeat(32)]: 4, ['xyz_' + 'abcdefghijklmnop']: 5, ['PSIM-1']: 6, Upper: 7, keep: 8 } } });
    expect(r.metrics).toEqual({ ok: 3, nested: { keep: 8 } });
    expect(JSON.stringify(r)).not.toMatch(/pia_|cfp_|dvk_|PSIM-/);
  });
  it('catches ids after a word character in string values (no \\b anchor)', () => {
    const r = viaFile({ metrics: { perAccount: ['x_BYR-ABCDEFGHIJ', `run_${PIA}`, 'abcCHK-1', 'fine'], note: 'zPCX-AAAA' }, limitations: ['see x_PSIM-1_20261210T1200', 'kept'], disclosures: ['a_cfp_bbbb'] });
    expect(r.metrics).toEqual({ perAccount: ['fine'] });
    expect(r.limitations).toEqual(['kept']);
    expect(r.disclosures).toEqual([]);
    expect(r.limitationsTruncated).toBe(true);
  });
  it('version and config are filtered as codes, not just truncated', () => {
    for (const bad of ['BYR-LEAK', 'x_CHK-1', 'Pay Benchmark v1', 'pia_' + 'a'.repeat(24), 'a'.repeat(41), 7]) {
      const r = viaFile({ version: bad, config: bad });
      expect(r.version).toBeNull();
      expect(r.config).toBeNull();
    }
  });
  it('positive control: a clean report passes unchanged', () => {
    const clean = { version: 'pay-benchmark-v1', config: 'rules_no_campaign', seeds: [1801, 1802], complete: true,
      frozen: { weightsVersion: 'pay-weights-v0', modelSha256: '4d6eaa17c20f1fdae3581dae5b63122dbef6cffe30f9db0fcff22afe8bd617c1' },
      metrics: { checkouts: 100, detectionByPattern: { card_testing: { labels: 4, detected: 3, rate: 0.75 }, reshipping_ring: { labels: 1, detected: 0, rate: 0 } }, falseDeclines: { count: 2, per1000: 1.5, usd: 100.25 }, chargebackRate: { byPattern: { benign: { rate: 0.0123 } } } },
      model: { perPattern: { stolen_card: { auc: 0.9 } }, byPersona: { household: { greyRate: 0.1 } } },
      campaigns: { perLabel: [{ pattern: 'card_testing', jaccard: 0.5, minutesToDetect: null }] },
      disclosures: ['simulated_data_only', 'issuer_decisions_simulated'], limitations: ['Simulated data only; adr and pia words alone are fine.'] };
    const r = viaFile(clean);
    expect(r).toMatchObject({ version: clean.version, config: clean.config, seeds: clean.seeds, complete: true, heldOut: false, frozen: clean.frozen, metrics: clean.metrics, model: clean.model, campaigns: clean.campaigns, disclosures: clean.disclosures, limitations: clean.limitations, limitationsTruncated: false });
  });
});

describe('honesty fields and held-out marking (review M2)', () => {
  it('BENCHMARK_HELD_OUT_SEEDS mirrors the evaluation seed set', () => {
    expect([...BENCHMARK_HELD_OUT_SEEDS]).toEqual([...PAY_BENCHMARK_SEEDS]);
  });
  it('a benchmark report is heldOut only when its own seeds are the benchmark episode', async () => {
    expect((await get(`${I}/benchmark/reports/rules`)).body.data.heldOut).toBe(false);   // seeds [1801] only
    const full = await get(`${I}/benchmark/reports/rules_no_campaign`);
    expect(full.body.data).toMatchObject({ heldOut: true, seeds: [1806, 1805, 1804, 1803, 1802, 1801], dataset: { buyers: 150, merchants: 20 } });
    const d = mkdtempSync(path.join(tmpdir(), 'pay-ho-'));
    writeFileSync(path.join(d, 'r.json'), JSON.stringify({ seeds: [1801, 1802, 1803, 1804, 1805, 1807] }));
    expect(readReport(d, 'r.json').heldOut).toBe(false);
  });
  it('the evaluation report serves frozen versions, model bands, honesty checks, dataset size and label count', async () => {
    const r = await get(`${I}/evaluation/reports/held_out`);
    expect(r.body.data).toMatchObject({ weightsVersion: 'pay-weights-v0', actionsVersion: 'pay-actions-v2', campaignConfigVersion: 'pay-campaign-v1', modelBands: { greyFrom: 10, highFrom: 71 }, checks: { vectorMismatches: 0, modelUnavailable: 0, bandMismatches: 0, campaignPostureMismatches: 0 }, dataset: { buyers: 150, merchants: 20, minutes: 60, historyDays: 14 }, labels: 69 });
  });
  it('the committed calibration report reads with its honesty fields and no identifier', () => {
    const r = readReport(REPORTS_DIR.intelligence, INTELLIGENCE_REPORT_FILES.calibration);
    expect(r).not.toBeNull();
    expect(r.complete).toBe(true);
    expect(Object.keys(r.checks).length).toBeGreaterThan(0);
    expect(r.modelBands).toHaveProperty('greyFrom');
    expect(Number.isInteger(r.labels)).toBe(true);
    expect(r.weightsVersion).toMatch(/^pay-weights-/);
    expect(JSON.stringify(r)).not.toMatch(/BYR-|CHK-|PCX-|PSIM-|PCAL-|SLR-|pi[acdibs]_|cfp_|dvk_|ipk_|adr_|ctok_/);
  });
});

describe('open stored reports', () => {
  it('the allow-lists mirror the evaluation file names (production never imports evaluation/**)', () => {
    expect(Object.keys(BENCHMARK_REPORT_FILES)).toEqual([...CONFIGS]);
    for (const c of CONFIGS) expect(BENCHMARK_REPORT_FILES[c]).toBe(path.basename(reportPathFor(c)));
    expect(INTELLIGENCE_REPORT_FILES).toEqual({ held_out: path.basename(HELD_OUT_REPORT), calibration: path.basename(CALIBRATION_REPORT) });
    expect(REPORT_MAX_BYTES).toBe(512 * 1024);
  });
  it('list and read whitelisted report fields; oversize, symlinked and unknown names are refused', async () => {
    const list = await get(`${I}/benchmark/reports`);
    expect(list.body.data.reports.map(r => r.config)).toEqual(['rules', 'rules_no_campaign']);
    const r = await get(`${I}/benchmark/reports/rules`);
    expect(r.body.data).toMatchObject({ config: 'rules', complete: true, metrics: { detectionByPattern: { card_testing: { rate: 0.75 } } } });
    expect(JSON.stringify(r.body)).not.toMatch(/BYR-|CHK-LEAK|secret/);
    expect((await get(`${I}/benchmark/reports/all`)).status).toBe(404);
    expect((await get(`${I}/benchmark/reports/rules_model`)).status).toBe(404);
    expect((await get(`${I}/benchmark/reports/..%2Fpaid-ledger`)).status).toBe(404);
    for (const k of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) expect((await get(`${I}/benchmark/reports/${k}`)).status).toBe(404);
  });
  it('A13: network thresholds keep program, metric, threshold, verification and the verbatim note', async () => {
    const r = await get(`${I}/benchmark/reports/rules`);
    expect(r.body.data.networkThresholds[0]).toEqual({ program: 'Visa Acquirer Monitoring Program (VAMP, 2025)', metric: 'dispute and fraud ratio', threshold: null, verification: 'unverified', note: NOTE });
    expect(NOTE.length).toBeGreaterThan(80);
    expect(r.body.data.networkThresholds[1]).toMatchObject({ program: 'x', threshold: { rate: 0.009, count: 100 }, verification: 'unverified', note: null });
  });
  it('the held-out evaluation report is listed and readable (patterns and personas allowed in reports, A16)', async () => {
    const list = await get(`${I}/evaluation/reports`);
    expect(list.body.data.reports).toEqual([{ key: 'held_out', config: 'held_out', version: 'pay-intelligence-eval-v1', complete: true, seeds: [1701, 1702] }]);
    const r = await get(`${I}/evaluation/reports/held_out`);
    expect(r.body.data).toMatchObject({ heldOut: true, complete: true, modelSha256: 'a'.repeat(64), weightsVersion: 'pay-weights-v0', actionsVersion: 'pay-actions-v2', campaignConfigVersion: 'pay-campaign-v1', modelBands: { greyFrom: 10, highFrom: 71 }, checks: { vectorMismatches: 0, modelUnavailable: 0, bandMismatches: 0, campaignPostureMismatches: 0 }, dataset: { buyers: 150, merchants: 20, minutes: 60, historyDays: 14 }, labels: 69, model: { perPattern: { card_testing: { auc: 0.91 } } }, campaigns: { attack: 2, perLabel: [{ pattern: 'card_testing', jaccard: 0.5 }] }, boost: { asConfigured: { benignBoostedByPersona: { gifter: { accounts: 1 } } } } });
    expect((await get(`${I}/evaluation/reports/calibration`)).status).toBe(404);
    expect((await get(`${I}/evaluation/reports/constructor`)).status).toBe(404);
  });
  it('missing reports (before the live step) answer cleanly: empty lists and 404, never a 500', async () => {
    expect((await get('/off/benchmark/reports')).body).toEqual({ success: true, data: { reports: [] } });
    expect((await get('/off/evaluation/reports')).body).toEqual({ success: true, data: { reports: [] } });
    expect((await get('/off/benchmark/reports/rules')).status).toBe(404);
    expect((await get('/off/evaluation/reports/held_out')).status).toBe(404);
    expect(readReport(emptyDir, BENCHMARK_REPORT_FILES.rules)).toBeNull();
  });
});

describe('overview counts', () => {
  it('counts only', () => {
    const s = summarizeIntelligence({ scores: [{ model: { status: 'ok', band: 'grey' } }, { model: { status: 'unavailable' } }, {}], active: [{ memberCount: 3 }], closed24h: [{}] });
    expect(s).toEqual({ model: { scored: 1, unavailable: 1, byBand: { low: 0, grey: 1, high: 0 } }, campaigns: { active: 1, closed24h: 1, accountsInActive: 3 }, truncated: false });
  });
});
