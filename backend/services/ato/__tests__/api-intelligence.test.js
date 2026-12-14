// Plan ATO-4 rulings 20, 22 / R6: campaign data is admin-only, with infrastructure as kind + key prefix (keys are already
// keyed hashes); the open overview carries counts only; /status.campaigns is whitelisted; benchmark reports are served from
// stored files through a whitelist (unknown fields, bad ids, symlinks and oversize files never reach a response).
import { describe, it, expect } from 'vitest';
import express from 'express';
import { mkdtempSync, writeFileSync, symlinkSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { CampaignStore } from '../campaigns/store.js';
import { createAtoSecurityRouter, actionView, eventView, campaignView, createSingleFlightCache } from '../api.js';
import { listBenchmarkReports, readBenchmarkReport } from '../benchmark-reports.js';

const TOKEN = 'test-admin-token-0123456789';
const h = createInfraHasher('k'.repeat(32));
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const bank = h.key('bank', 'btok_mule');
const camp = (over = {}) => ({ campaignId: 'ACX-0123456789AB', status: 'ACTIVE', version: 'ato-campaign-v1', members: ['SLR-A', 'SLR-B', 'SLR-C'], memberCount: 3,
  infrastructure: [{ kind: 'bank', key: bank, net: null }], links: [{ member: 'SLR-A', key: bank }, { member: 'SLR-B', key: bank }], seedKinds: ['bank'],
  firstSeenAt: '2026-12-12T10:00:00.000Z', lastSeenAt: '2026-12-12T11:00:00.000Z', detectedAt: '2026-12-12T11:05:00.000Z', updatedAt: '2026-12-12T11:05:00.000Z', unresolvedMembers: 0, runId: 'SIM-1', simulated: true, ...over });
const report = (over = {}) => ({ reportId: 'ato-benchmark-20261214-0123abcd', generator: 'ato-benchmark-v1', createdAt: '2026-12-14T12:00:00.000Z', seeds: [601], anchor: '2026-12-08T12:00:00.000Z', episode: { sellers: 30, minutes: 60, historyDays: 14 },
  frozen: { weightsVersion: 'ato-weights-v4', featuresVersion: 'ato-features-v2', killChainVersion: 'kill-chain-v2', actionRulesVersion: 'ato-actions-v1', campaignVersion: 'ato-campaign-v1', modelVersion: 'ato-risk-v1', modelSha256: 'a'.repeat(64), modelBands: { greyFrom: 40, highFrom: 70 }, bands: { greyFrom: 31, highFrom: 80 } },
  modelSource: 'onnx', tritonParity: null, configs: { rules: { detection: { byType: { phishing: { labels: 6, detected: 6, rate: 1, firstActionStages: { ACCESS: 6 }, ttdSeconds: { median: 0, p90: 30 } } }, accountTakeover: { labels: 24, detected: 23, rate: 0.9583 } },
    cashout: { labels: 24, withCashout: 24, stoppedBeforeCashout: 24 }, payoutHeldUsd: 1000, attackPayoutUsd: 1200, friction: { stepUpsPer1000BenignLogins: 197, benignStepUps: 900, benignHolds: 80, benignHeldUsd: 30000 }, falseLockRecommendations: 5,
    campaigns: { groundTruth: 12, detected: 14, meanJaccard: 0.9, falseCampaigns: 2, benignMembers: 4, ttdMinutesMedian: 10 }, model: null, spendUsd: 0, sellerIds: ['SLR-LEAK'] } },
  limitations: ['simulated only'], ...over });

async function server({ db = fakeQueryDb(), runtime = null, dir = mkdtempSync(path.join(tmpdir(), 'bench-')) } = {}) {
  const app = express();
  app.use(createAtoSecurityRouter({ getDb: () => db, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => NOW, benchmarkReportsDir: dir }));
  const s = app.listen(0);
  const get = async (p, admin = false) => { const r = await fetch(`http://127.0.0.1:${s.address().port}${p}`, { headers: admin ? { 'x-safety-admin-token': TOKEN } : {} }); return { status: r.status, body: await r.json() }; };
  return { get, close: () => s.close(), db, dir };
}

describe('campaign routes (admin only)', () => {
  it('401 without the token; list, detail and graph with it; infrastructure as kind + 12-hex prefix', async () => {
    const db = fakeQueryDb();
    await new CampaignStore({ getDb: () => db }).upsert(camp());
    const { get, close } = await server({ db });
    try {
      for (const p of ['/campaigns', '/campaigns/ACX-0123456789AB', '/campaigns/ACX-0123456789AB/graph']) expect((await get(p)).status).toBe(401);
      const list = await get('/campaigns?hours=48', true);
      expect(list.body.data.campaigns).toHaveLength(1);
      expect(list.body.data.campaigns[0]).toMatchObject({ campaignId: 'ACX-0123456789AB', status: 'ACTIVE', memberCount: 3, infrastructure: [{ kind: 'bank', key: bank.slice(0, 'bank:'.length + 12), net: null }] });
      expect(JSON.stringify(list.body)).not.toContain(bank);   // never the full key
      expect(list.body.data.campaigns[0].runId).toBeUndefined();
      const detail = await get('/campaigns/ACX-0123456789AB', true);
      expect(detail.body.data.members).toEqual(['SLR-A', 'SLR-B', 'SLR-C']);
      const graph = await get('/campaigns/ACX-0123456789AB/graph', true);
      expect(graph.body.data.nodes.map(n => n.kind).sort()).toEqual(['account', 'account', 'account', 'bank']);
      expect(graph.body.data.links).toHaveLength(2);
      expect((await get('/campaigns/CMP-1', true)).status).toBe(400);
      expect((await get('/campaigns/ACX-FFFFFFFFFFFF', true)).status).toBe(404);
      expect((await get('/campaigns?status=NOPE', true)).status).toBe(400);
    } finally { close(); }
  });
  it('without migration 025 the admin list answers 503 with migrationRequired', async () => {
    const inner = fakeQueryDb();
    const db = { ...inner, query: async (t, ...r) => { if (t === 'ato_campaigns') throw Object.assign(new Error('relation "ato_campaigns" does not exist'), { code: '42P01' }); return inner.query(t, ...r); } };
    const { get, close } = await server({ db });
    try { expect(await get('/campaigns', true)).toMatchObject({ status: 503, body: { migrationRequired: true } }); } finally { close(); }
  });
});

describe('open overview and status', () => {
  it('/overview carries campaign counts only; /status.campaigns is whitelisted', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(camp());
    await s.upsert(camp({ campaignId: 'ACX-00000000000B', status: 'CLOSED', updatedAt: '2026-12-12T09:00:00.000Z' }));
    const runtime = { campaignsStatus: { enabled: true, reason: null }, campaigns: { status: () => ({ graph: 'ok', ticks: 3, active: 1, hotHits: { bank: 2 }, secretKey: 'x' }) } };
    const { get, close } = await server({ db, runtime });
    try {
      const o = await get('/overview?hours=24');
      expect(o.body.data.campaigns).toEqual({ active: 1, closed24h: 1, accountsInActive: 3 });
      expect(JSON.stringify(o.body)).not.toMatch(/ACX-|SLR-A|bank:/);
      const st = await get('/status');
      expect(st.body.data.campaigns).toMatchObject({ enabled: true, graph: 'ok', ticks: 3, active: 1, hotHits: { bank: 2 } });
      expect(st.body.data.campaigns.secretKey).toBeUndefined();
    } finally { close(); }
  });
});

describe('benchmark reports (open, whitelisted)', () => {
  it('lists valid files newest first and serves a whitelisted report; unknown fields, bad ids and symlinks never pass', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-'));
    writeFileSync(path.join(dir, 'ato-benchmark-20261214-0123abcd.json'), JSON.stringify(report()));
    writeFileSync(path.join(dir, 'ato-benchmark-20261215-ffffffff.json'), '{ not json');
    writeFileSync(path.join(dir, 'notes.json'), JSON.stringify(report()));
    symlinkSync(path.join(dir, 'ato-benchmark-20261214-0123abcd.json'), path.join(dir, 'ato-benchmark-20261216-00000000.json'));
    const { get, close } = await server({ dir });
    try {
      const list = await get('/benchmark/reports');
      expect(list.body.data.reports.map(r => r.reportId)).toEqual(['ato-benchmark-20261214-0123abcd']);
      const one = await get('/benchmark/reports/ato-benchmark-20261214-0123abcd');
      expect(one.body.data.configs.rules.detection.accountTakeover).toEqual({ labels: 24, detected: 23, rate: 0.9583 });
      expect(JSON.stringify(one.body)).not.toContain('SLR-LEAK');
      expect((await get('/benchmark/reports/..%2Fsecret')).status).toBe(400);
      expect((await get('/benchmark/reports/ato-benchmark-20991231-00000000')).status).toBe(404);
    } finally { close(); }
  });
});

describe('Task 13 carries', () => {
  it('a superseded campaign is served CLOSED with its reason and the surviving id (admin list and detail)', async () => {
    const db = fakeQueryDb();
    await new CampaignStore({ getDb: () => db }).upsert(camp({ campaignId: 'ACX-00000000000C', status: 'CLOSED', closedReason: 'superseded', supersededBy: 'ACX-0123456789AB' }));
    const { get, close } = await server({ db });
    try {
      const d = await get('/campaigns/ACX-00000000000C', true);
      expect(d.body.data).toMatchObject({ status: 'CLOSED', closedReason: 'superseded', supersededBy: 'ACX-0123456789AB' });
      const l = await get('/campaigns?status=CLOSED', true);
      expect(l.body.data.campaigns[0]).toMatchObject({ closedReason: 'superseded', supersededBy: 'ACX-0123456789AB' });
    } finally { close(); }
  });
  it('B-m4: admin action and event views carry the model score and the campaign evidence kinds, never keys', () => {
    const model = { version: 'ato-risk-v1', value: 83, band: 'high', status: 'ok', mode: 'shadow', wouldRaise: true, secret: 'x' };
    const a = actionView({ actionId: 'ACT-1', policyId: 'TS-ATO-LOCK', mode: 'shadow', action: 'LOCK', outcome: 'would_have', sellerId: 'SLR-A', eventId: 'AEV-1', eventType: 'LOGIN_SUCCESS', ts: 't', model, campaignHits: ['bank', 'device', bank, 'x y'], deviceKey: 'device:abc', bankKey: bank });
    expect(a.model).toEqual({ version: 'ato-risk-v1', score: 83, band: 'high', status: 'ok' });
    expect(a.campaignHits).toEqual(['bank', 'device']);
    expect(JSON.stringify(a)).not.toMatch(/bank:|device:abc|secret/);
    expect(actionView({ actionId: 'ACT-2', policyId: 'p', mode: 'shadow', action: 'LOCK', outcome: 'would_have', sellerId: 'S', eventId: 'e', eventType: 't', ts: 't' })).toMatchObject({ model: null, campaignHits: [] });
    const e = eventView({ eventId: 'AEV-1', type: 'LOGIN_SUCCESS', ts: 't', sellerId: 'SLR-A', model, campaignHits: ['bank'], bankKey: bank });
    expect(e.model).toEqual({ version: 'ato-risk-v1', score: 83, band: 'high', status: 'ok' });
    expect(JSON.stringify(e)).not.toContain(bank);
  });
  it('the report whitelist carries the Task 11 fix-round shapes (seed check, computed ONNX hash, paid block, superseded/stale campaigns) and nothing else', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-'));
    const base = report();
    const cfg = base.configs.rules;
    const full = report({ seedsOverride: true, overlap: [101, 'SLR-LEAK7', 611], frozen: { ...base.frozen, onnxSha256: 'b'.repeat(64) },
      configs: { rules_agent: { ...cfg, campaigns: { ...cfg.campaigns, supersededCampaigns: 3, staleCampaigns: 4, staleFalseCampaigns: 1, ids: ['SLR-LEAK8'] },
        paid: { maxUsd: 1, allocatedUsd: 1, spentUsd: 0.31, capRefused: 0, model: 'SLR-LEAK9' } }, rules: { ...cfg, paid: null } } });
    writeFileSync(path.join(dir, 'ato-benchmark-20261214-0123abcd.json'), JSON.stringify(full));
    const { get, close } = await server({ dir });
    try {
      const r = (await get('/benchmark/reports/ato-benchmark-20261214-0123abcd')).body.data;
      expect(r.seedsOverride).toBe(true);
      expect(r.overlap).toEqual([101, 611]);
      expect(r.frozen.onnxSha256).toBe('b'.repeat(64));
      expect(r.configs.rules_agent.paid).toEqual({ maxUsd: 1, allocatedUsd: 1, spentUsd: 0.31, capRefused: 0 });
      expect(r.configs.rules.paid).toBeNull();
      expect(r.configs.rules_agent.campaigns).toMatchObject({ supersededCampaigns: 3, staleCampaigns: 4, staleFalseCampaigns: 1, falseCampaigns: 2 });
      expect(JSON.stringify(r)).not.toMatch(/LEAK/);
    } finally { close(); }
  });
  it('the report whitelist carries the Task 11 shapes (review, agent, cashout.byType, friction.bankChange, campaign counts, vectorMismatch) and nothing else', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-'));
    const base = report();
    const cfg = base.configs.rules;
    const full = report({ review: { maxPerHour: 1000, callsPerMinute: 60, queueMax: 200, leak: 'SLR-LEAK2' }, tritonParity: { maxAbsDiff: 1e-7, n: 10, sellerId: 'SLR-LEAK3' }, configs: { all: { ...cfg,
      cashout: { ...cfg.cashout, byType: { takeover_ring: { labels: 18, withCashout: 18, stoppedBeforeCashout: 16, sellerId: 'SLR-LEAK4' }, 'bad key!': { labels: 1 } } },
      friction: { ...cfg.friction, bankChange: { benignEvents: 54, benignWithAction: 3, wouldBeStepUps: 3, ids: ['SLR-LEAK5'] } },
      campaigns: { ...cfg.campaigns, attackCampaigns: 12, mixedCampaigns: 1 }, model: { scoredEvents: 10, unscoredEvents: 1, vectorMismatch: 2 },
      agent: { reviewed: 7, skippedBy: { hourly_cap: 2, 'bad key!': 3 }, capRefused: 1, prompt: 'SLR-LEAK6' } } } });
    writeFileSync(path.join(dir, 'ato-benchmark-20261214-0123abcd.json'), JSON.stringify(full));
    const { get, close } = await server({ dir });
    try {
      const r = (await get('/benchmark/reports/ato-benchmark-20261214-0123abcd')).body.data;
      const c = r.configs.all;
      expect(r.review).toEqual({ maxPerHour: 1000, callsPerMinute: 60, queueMax: 200 });
      expect(r.tritonParity).toEqual({ maxAbsDiff: 1e-7, n: 10 });
      expect(c.cashout.byType).toEqual({ takeover_ring: { labels: 18, withCashout: 18, stoppedBeforeCashout: 16 } });
      expect(c.friction.bankChange).toEqual({ benignEvents: 54, benignWithAction: 3, wouldBeStepUps: 3 });
      expect(c.campaigns).toMatchObject({ attackCampaigns: 12, mixedCampaigns: 1, falseCampaigns: 2 });
      expect(c.model).toEqual({ scoredEvents: 10, unscoredEvents: 1, vectorMismatch: 2 });
      expect(c.agent).toEqual({ reviewed: 7, skippedBy: { hourly_cap: 2 }, capRefused: 1 });
      expect(JSON.stringify(r)).not.toMatch(/LEAK|bad key/);
    } finally { close(); }
  });
  it('D-m12: the open report list is single-flight cached (a file added within the TTL is not listed yet)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-'));
    writeFileSync(path.join(dir, 'ato-benchmark-20261214-0123abcd.json'), JSON.stringify(report()));
    const { get, close } = await server({ dir });
    try {
      expect((await get('/benchmark/reports')).body.data.reports).toHaveLength(1);
      writeFileSync(path.join(dir, 'ato-benchmark-20261215-0123abcd.json'), JSON.stringify(report({ reportId: 'ato-benchmark-20261215-0123abcd' })));
      expect((await get('/benchmark/reports')).body.data.reports).toHaveLength(1);
    } finally { close(); }
  });
});

describe('Task 13 hardening', () => {
  it('overview: closed24h selects by updatedAt (not lastSeenAt); a throwing campaign read leaves campaigns null (200)', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(camp());
    await s.upsert(camp({ campaignId: 'ACX-00000000000B', status: 'CLOSED', closedReason: 'stale', lastSeenAt: '2026-12-08T10:00:00.000Z', firstSeenAt: '2026-12-08T09:00:00.000Z', updatedAt: '2026-12-12T09:00:00.000Z' }));
    const a = await server({ db });
    try { expect((await a.get('/overview?hours=24')).body.data.campaigns).toEqual({ active: 1, closed24h: 1, accountsInActive: 3 }); } finally { a.close(); }
    const inner = fakeQueryDb();
    const bad = { ...inner, query: async (t, ...r) => { if (t === 'ato_campaigns') throw Object.assign(new Error('boom'), { code: 'EX9' }); return inner.query(t, ...r); } };
    const b = await server({ db: bad });
    try {
      const o = await b.get('/overview?hours=24');
      expect(o.status).toBe(200);
      expect(o.body.data).toMatchObject({ campaigns: null, campaignsMigrationRequired: false });
    } finally { b.close(); }
  });
  it('a wrong admin token is 401 on every campaign route, graph included', async () => {
    const { close, db } = await server();
    const app = express();
    app.use(createAtoSecurityRouter({ getDb: () => db, getRuntime: () => null, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => NOW }));
    const s = app.listen(0);
    try {
      for (const p of ['/campaigns', '/campaigns/ACX-0123456789AB', '/campaigns/ACX-0123456789AB/graph']) expect((await fetch(`http://127.0.0.1:${s.address().port}${p}`, { headers: { 'x-safety-admin-token': 'wrong-token' } })).status).toBe(401);
    } finally { s.close(); close(); }
  });
  it('keyPrefix emits only a known kind and lowercase hex; anything else is kind: only', () => {
    const v = campaignView(camp({ infrastructure: [{ kind: 'bank', key: 'bank:ZZ<script>', net: null }, { kind: 'evil', key: 'evil:abcdef', net: null }, { kind: 'ip', key: 'ip:0123456789abcdef0123abcd', net: null }] }));
    expect(v.infrastructure.map(i => i.key)).toEqual(['bank:', 'unknown:', 'ip:0123456789ab']);
  });
  it('limitations are printable (Unicode allowed, no control chars), <= 600 chars, <= 20 with a truncation flag; an oversize report file is refused; the list needs the .json suffix and slices before reading', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-'));
    const lims = ['ok', 'bad\u0000ctl', 'x'.repeat(700), 'unicode \u2014 dash and \u2264 sign', ...Array.from({ length: 25 }, (_, i) => `l${i}`)];
    writeFileSync(path.join(dir, 'ato-benchmark-20261214-0123abcd.json'), JSON.stringify(report({ limitations: lims })));
    writeFileSync(path.join(dir, 'ato-benchmark-20261213-0123abcd'), JSON.stringify(report({ reportId: 'ato-benchmark-20261213-0123abcd' })));
    writeFileSync(path.join(dir, 'ato-benchmark-20261215-0123abcd.json'), JSON.stringify(report({ reportId: 'ato-benchmark-20261215-0123abcd', pad: 'p'.repeat(2.1 * 1024 * 1024) })));
    const { get, close } = await server({ dir });
    try {
      const one = (await get('/benchmark/reports/ato-benchmark-20261214-0123abcd')).body.data;
      expect(one.limitations).toHaveLength(20);
      expect(one.limitationsTruncated).toBe(true);
      expect(one.limitations.slice(0, 2)).toEqual(['ok', 'unicode \u2014 dash and \u2264 sign']);
      expect(one.limitations.every(l => l.length <= 600 && !/[\u0000-\u001f\u007f]/.test(l))).toBe(true);
      expect(one.limitations).not.toContain('bad\u0000ctl');
      expect((await get('/benchmark/reports/ato-benchmark-20261215-0123abcd')).status).toBe(404);   // > 2 MB
      expect((await get('/benchmark/reports/ato-benchmark-20261213-0123abcd')).status).toBe(404);   // no .json suffix
      expect((await get('/benchmark/reports')).body.data.reports.map(r => r.reportId)).toEqual(['ato-benchmark-20261214-0123abcd']);
    } finally { close(); }
    expect(listBenchmarkReports({ dir, limit: 1 })).toEqual([]);   // newest name first (the oversize one) is the only one read
  });
  it('open report cache: a 404 is not cached (the file appears later), and the cache map is capped', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-'));
    const { get, close } = await server({ dir });
    try {
      expect((await get('/benchmark/reports/ato-benchmark-20261214-0123abcd')).status).toBe(404);
      writeFileSync(path.join(dir, 'ato-benchmark-20261214-0123abcd.json'), JSON.stringify(report()));
      expect((await get('/benchmark/reports/ato-benchmark-20261214-0123abcd')).status).toBe(200);
    } finally { close(); }
    const cache = createSingleFlightCache({ ttlMs: 1e9, maxEntries: 3 });
    for (let i = 0; i < 10; i++) await cache.get(`k${i}`, () => i);
    expect(cache.size()).toBeLessThanOrEqual(3);
  });
});

describe('final fix I2: the committed stored benchmark report', () => {
  it('every committed stored report opens with the model card leave-one-type-out caveat and per-type AUC, nothing truncated; the newest free report matches the committed card', () => {
    const list = listBenchmarkReports();
    expect(list.length).toBeGreaterThan(0);
    for (const { reportId } of list) {
      const r = readBenchmarkReport(reportId);
      expect(r.limitations[0]).toMatch(/absent from training/);
      expect(r.limitations[1]).toMatch(/^Model card leave-one-type-out AUC: credential_stuffing \d\.\d{3}/);
      expect(r.limitationsTruncated).toBe(false);
    }
    const meta = JSON.parse(readFileSync(path.join(process.cwd(), 'backend/ml-training/model-repository/ato-risk-v1/meta.json'), 'utf8'));
    const card = JSON.parse(readFileSync(path.join(process.cwd(), 'backend/ml-training/model-repository/ato-risk-v1/model_card.json'), 'utf8'));
    const current = list.map(x => readBenchmarkReport(x.reportId)).filter(r => r.frozen?.modelSha256 === meta.sha256 && Object.keys(r.configs).join() === 'rules,rules_no_campaign,rules_model');
    expect(current.length).toBeGreaterThan(0);   // the free benchmark was re-run on the committed model
    const cs = card.leaveOneTypeOut.credential_stuffing.auc.toFixed(3);
    expect(current[0].limitations[1]).toContain(`credential_stuffing ${cs}`);
  });
});
