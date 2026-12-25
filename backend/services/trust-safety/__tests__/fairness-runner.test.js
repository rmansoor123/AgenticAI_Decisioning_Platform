import { describe, it, expect, vi } from 'vitest';
import { loadSellerChecks } from '../governance/fairness-source.js';
import { fairnessWindow, runFairnessAudit, startFairnessAudits, runFairnessCli, USAGE } from '../governance/fairness-runner.js';
import { FairnessStore, summarizeAudit, AUDIT_ID_RE } from '../../../agents/core/safety/governance/fairness-store.js';
import { registerGovernanceExtension, resetGovernanceExtensions } from '../governance/extensions.js';
import { atoGovernanceExtension } from '../../ato/governance/extension.js';
import { ATO_FAIRNESS_RATES } from '../../ato/governance/fairness-source.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const W = { windowStart: '2026-12-05T00:00:00.000Z', windowEnd: '2026-12-12T00:00:00.000Z' };
function seed() {
  const db = fakeQueryDb();
  const put = (t, id, d) => { if (!db.tables.has(t)) db.tables.set(t, new Map()); db.tables.get(t).set(id, { data: d }); };
  put('sellers', 'S1', { sellerId: 'S1', country: 'DE', createdAt: '2026-11-20T00:00:00.000Z', email: 'private@example.com' });
  put('sellers', 'S2', { sellerId: 'S2', country: 'US', createdAt: '2023-01-01T00:00:00.000Z' });
  put('safety_scans', 'SCN-1', { scanId: 'SCN-1', status: 'done', checkpoint: 'listing', sellerId: 'S1', action: 'allow', wouldBeAction: 'block', triggeredPolicyId: null, policyScores: { 'TS-LST-SCAM-PATTERN': 0.95, 'TS-LST-PROHIBITED-ITEM': 0.2 }, completedAt: '2026-12-06T10:00:00.000Z' });
  put('safety_scans', 'SCN-2', { scanId: 'SCN-2', status: 'done', checkpoint: 'review', sellerId: 'S2', action: 'allow', wouldBeAction: 'allow', completedAt: '2026-12-07T10:00:00.000Z' });
  put('safety_scans', 'SCN-3', { scanId: 'SCN-3', status: 'done', checkpoint: 'listing', sellerId: 'S2', action: 'allow', wouldBeAction: 'flag', completedAt: '2026-12-12T00:00:00.000Z' });   // end is exclusive
  put('safety_scans', 'SCN-4', { scanId: 'SCN-4', status: 'failed', checkpoint: 'listing', sellerId: 'S2', completedAt: '2026-12-07T10:00:00.000Z' });
  put('safety_scans', 'SCN-5', { scanId: 'SCN-5', status: 'done', checkpoint: 'image', sellerId: 'S9', action: 'allow', wouldBeAction: 'allow', completedAt: '2026-12-08T10:00:00.000Z' }); // unknown seller
  put('conversations', 'C1', { conversationId: 'C1', sellerId: 'S2', buyerId: 'B1' });
  put('messages', 'M1', { messageId: 'M1', conversationId: 'C1', senderId: 'S2', senderRole: 'seller', verdictId: 'SV-M1', createdAt: '2026-12-09T10:00:00.000Z', body: 'private body' });
  put('messages', 'M2', { messageId: 'M2', conversationId: 'C1', senderId: 'B1', senderRole: 'buyer', verdictId: 'SV-M2', createdAt: '2026-12-09T11:00:00.000Z' });
  put('safety_verdicts', 'SV-M1', { verdictId: 'SV-M1', checkpoint: 'message', action: 'allow', wouldBeAction: 'escalate', triggeredPolicyId: null, policyResults: [{ policyId: 'TS-MSG-OFFPLATFORM-PAY', wouldBe: 'escalate' }], createdAt: '2026-12-09T10:00:00.000Z' });
  return db;
}

describe('seller-attributed checks (plan e ruling 15)', () => {
  it('reads completed scans and seller-sent message verdicts inside [start, end), with group keys and no PII', async () => {
    const db = seed();
    const { checks, source } = await loadSellerChecks(() => db, W);
    expect(checks.map(c => [c.sellerId, c.source, c.wouldBe, c.effective, c.policyId]).sort()).toEqual([
      ['S1', 'scan:listing', 'block', 'allow', 'TS-LST-SCAM-PATTERN'],
      ['S2', 'message', 'escalate', 'allow', 'TS-MSG-OFFPLATFORM-PAY'],
      ['S2', 'scan:review', 'allow', 'allow', null],
      ['S9', 'scan:image', 'allow', 'allow', null]]);
    expect(checks.find(c => c.sellerId === 'S1').groups).toEqual({ language: 'de', country: 'DE', account_age: 'lt_30d' });
    expect(checks.map(c => [c.sellerId, c.languageSource]).sort()).toEqual([['S1', 'country_proxy'], ['S2', 'country_proxy'], ['S2', 'country_proxy'], ['S9', 'unknown']]);
    expect(checks.find(c => c.sellerId === 'S9').groups).toEqual({ language: 'unknown', country: 'unknown', account_age: 'unknown' });
    expect(source).toMatchObject({ scans: 3, messages: 1, sellersMissing: 1, truncated: false });
    expect(JSON.stringify({ checks, source })).not.toMatch(/private/);
    expect(db.calls.filter(c => c.op === 'getAll')).toEqual([]);   // indexed queries only, no table scans
  });
});

describe('runner, store and scheduler (ruling 18)', () => {
  it('window = previous N full UTC days; a run stores an audit whose summary has no group detail', async () => {
    expect(fairnessWindow(new Date('2026-12-12T15:30:00Z'), 7)).toEqual({ windowStart: '2026-12-05T00:00:00.000Z', windowEnd: '2026-12-12T00:00:00.000Z', windowDays: 7 });
    const db = seed();
    const store = new FairnessStore({ getDb: () => db, now: () => '2026-12-12T15:30:00.000Z' });
    const { audit, result } = await runFairnessAudit({ getDb: () => db, store, now: new Date('2026-12-12T15:30:00Z'), actor: 't' });
    expect(audit.auditId).toMatch(AUDIT_ID_RE);
    // Adapted (bucketed shape): totals and source counts are coarse buckets, never exact numbers.
    expect(audit).toMatchObject({ windowEnd: W.windowEnd, totals: { checks: '1-19', sellers: '1-19' }, actor: 't', source: { scans: '1-19', messages: '1-19', sellersMissing: '1-19', truncated: false } });
    expect(result.dimensions.country.groups.length).toBeGreaterThan(0);   // L6a: no vacuous .every
    expect(result.dimensions.country.groups.every(g => g.status === 'insufficient_data')).toBe(true);   // tiny data -> no ratios
    expect(JSON.stringify(audit)).not.toMatch(/"(sellerId|sellers?|n|counts?)":\s*\d|S1|S2|S9|private/);
    expect((await store.latest()).auditId).toBe(audit.auditId);
    expect(Object.keys(summarizeAudit(audit)).sort()).toEqual(['alertCount', 'auditId', 'createdAt', 'scope', 'totals', 'truncated', 'windowDays', 'windowEnd', 'windowStart']);
    expect(summarizeAudit(audit).scope).toBe('marketplace');
    const dry = await runFairnessAudit({ getDb: () => db, store, now: new Date('2026-12-12T15:30:00Z'), actor: 't', dryRun: true });
    expect(dry.audit).toBe(null);
    expect((await store.list({ limit: 10 })).length).toBe(1);
  });

  it('the tick runs only when the newest stored window is >= 7 days older than the current window; failures are logged, never thrown', async () => {
    const run = vi.fn(async () => ({ audit: { auditId: 'FA-20261212-abcd' }, result: { alerts: [] } }));
    const log = vi.fn();
    const clock = () => Date.parse('2026-12-12T15:30:00Z');
    let latest = { windowEnd: '2026-12-05T00:00:00.000Z' };
    const sched = startFairnessAudits({ store: { latest: async () => latest }, run, clock, log, checkEveryMs: 3600e3, initialDelayMs: 3600e3 });
    await sched.tick();
    expect(run).toHaveBeenCalledTimes(1);
    latest = { windowEnd: '2026-12-12T00:00:00.000Z' };
    await sched.tick();
    expect(run).toHaveBeenCalledTimes(1);
    latest = null;
    await sched.tick();
    expect(run).toHaveBeenCalledTimes(2);
    const latestFn = vi.fn(async () => { throw Object.assign(new Error('relation "safety_fairness_audits" does not exist'), { code: '42P01' }); });
    const failing = startFairnessAudits({ store: { latest: latestFn }, run, clock, log, checkEveryMs: 3600e3, initialDelayMs: 3600e3 });
    await expect(failing.tick()).resolves.toBeUndefined();
    expect(log.mock.calls.at(-1)[0]).toMatch(/apply migration 021/);
    // Migration 021 absent: one warning, then the scheduler stops itself and never queries again.
    const calls = log.mock.calls.length;
    await failing.tick();
    expect(log.mock.calls.length).toBe(calls);
    sched.stop(); failing.stop();
  });

  it('CLI: --help without DB access; strict flags; refuses off Postgres; --dry-run stores nothing', async () => {
    const lines = [];
    const db = seed();
    const deps = { initDb: vi.fn(async () => {}), backendType: () => 'postgres', getDb: () => db, log: (l) => lines.push(l) };
    expect(await runFairnessCli({ argv: ['n', 'c', '--help'], ...deps })).toBe(0);
    expect(lines[0]).toBe(USAGE);
    expect(deps.initDb).not.toHaveBeenCalled();
    await expect(runFairnessCli({ argv: ['n', 'c', '--window', '7'], ...deps })).rejects.toThrow(/unknown flag/);
    await expect(runFairnessCli({ argv: ['n', 'c', '--window-days', '0'], ...deps })).rejects.toThrow(/window-days/);
    await expect(runFairnessCli({ argv: ['n', 'c', '--end', '12/12/2026'], ...deps })).rejects.toThrow(/--end/);
    await expect(runFairnessCli({ argv: ['n', 'c'], ...deps, backendType: () => 'sqlite' })).rejects.toThrow(/postgres/);
    expect(await runFairnessCli({ argv: ['n', 'c', '--dry-run', '--end', '2026-12-12'], ...deps })).toBe(0);
    expect(db.tables.get('safety_fairness_audits')?.size ?? 0).toBe(0);
    expect(lines.join('\n')).toMatch(/checks 1-19/);
    expect(lines.join('\n')).not.toMatch(/S1|S2|S9|private/);
  });
});

describe('ATO scope (ATO-4 Task 12; injected through the governance extensions, D-m11)', () => {
  const NOW = new Date('2026-12-12T15:30:00Z');
  const atoLoad = vi.fn(async () => ({ checks: [{ sellerId: 'A1', at: '2026-12-10T00:00:00.000Z', wouldBe: ['step_up'], effective: [], policyByRate: { step_up: 'TS-ATO-STEP-UP' }, groups: { language: 'en', country: 'US', account_age: 'y1_2' } }], source: { events: 1, actions: 1, sellersMissing: 0, truncated: false } }));
  it('stores scope ato, computes with the ATO rates and publishes bucketed event/action counts; marketplace rows stay scope-less', async () => {
    const db = seed();
    const store = new FairnessStore({ getDb: () => db, now: () => '2026-12-12T15:30:00.000Z' });
    const { audit, result, source } = await runFairnessAudit({ getDb: () => db, store, now: NOW, actor: 't', scope: 'ato', scopes: { ato: { load: atoLoad, rates: ATO_FAIRNESS_RATES } } });
    expect(audit.scope).toBe('ato');
    expect(result.config.rates).toEqual(ATO_FAIRNESS_RATES);
    expect(source).toEqual({ events: '1-19', actions: '1-19', sellersMissing: '0', truncated: false });
    const m = await runFairnessAudit({ getDb: () => db, store, now: NOW, actor: 't' });
    expect(m.audit.scope).toBeUndefined();
    expect((await store.latest({ scope: 'ato' })).auditId).toBe(audit.auditId);
    expect((await store.latest({ scope: 'marketplace' })).auditId).toBe(m.audit.auditId);
    await expect(runFairnessAudit({ getDb: () => db, store, now: NOW, actor: 't', scope: 'nope' })).rejects.toThrow(/unknown fairness scope/);
  });
  it('the scheduler asks the store for the latest audit of ITS scope only and logs the scope', async () => {
    const latest = vi.fn(async () => ({ windowEnd: '2026-12-05T00:00:00.000Z' }));
    const run = vi.fn(async () => ({ audit: { auditId: 'FA-20261212-abcd' }, result: { alerts: [] } }));
    const log = vi.fn();
    const sched = startFairnessAudits({ store: { latest }, run, scope: 'ato', clock: () => NOW.getTime(), log, checkEveryMs: 3600e3, initialDelayMs: 3600e3 });
    await sched.tick();
    expect(latest).toHaveBeenCalledWith({ scope: 'ato' });
    expect(log.mock.calls.at(-1)[0]).toMatch(/fairness audit \(ato\)/);
    sched.stop();
  });
  it('CLI: --scope ato runs the injected ATO scope (dry run), --scope nope is rejected before any DB access', async () => {
    resetGovernanceExtensions();
    registerGovernanceExtension({ ...atoGovernanceExtension, fairnessScope: { ...atoGovernanceExtension.fairnessScope, load: atoLoad } });
    const lines = [];
    const db = seed();
    const deps = { initDb: vi.fn(async () => {}), backendType: () => 'postgres', getDb: () => db, log: (l) => lines.push(l) };
    await expect(runFairnessCli({ argv: ['n', 'c', '--scope', 'nope'], ...deps })).rejects.toThrow(/--scope must be one of marketplace\|ato/);
    expect(deps.initDb).not.toHaveBeenCalled();
    expect(await runFairnessCli({ argv: ['n', 'c', '--scope', 'ato', '--dry-run', '--end', '2026-12-12'], ...deps })).toBe(0);
    expect(lines.join('\n')).toMatch(/\[ato\] window .*events 1-19, actions 1-19/);
    expect(atoLoad).toHaveBeenCalled();
    expect(db.tables.get('safety_fairness_audits')?.size ?? 0).toBe(0);
    expect(USAGE).toMatch(/--scope marketplace\|ato/);
    resetGovernanceExtensions();
  });
});


describe('payments scope (Payments P4 Task 11): a scope may carry dimensions and subjects', () => {
  it('computes with the scope dimensions and counts check.subjectId; the stored result names only those dimensions', async () => {
    const db = fakeQueryDb();
    const store = new FairnessStore({ getDb: () => db, now: () => '2026-12-12T15:30:00.000Z' });
    const checks = Array.from({ length: 30 }, (_, i) => ({ subjectId: `B${i % 6}`, at: '2026-12-10T00:00:00.000Z', wouldBe: i % 3 ? [] : ['three_ds'], effective: [], policyByRate: { three_ds: 'TS-PAY-3DS' }, groups: { country: 'US', card_type: 'credit', account_age: 'y1_2' } }));
    const load = vi.fn(async () => ({ checks, source: { events: 30, actions: 10, sellersMissing: 0, truncated: false } }));
    const { audit, result } = await runFairnessAudit({ getDb: () => db, store, now: new Date('2026-12-12T15:30:00Z'), actor: 't', scope: 'payments', scopes: { payments: { load, rates: ['three_ds', 'actioned'], dimensions: ['country', 'card_type', 'account_age'] } } });
    expect(audit.scope).toBe('payments');
    expect(Object.keys(result.dimensions)).toEqual(['country', 'card_type', 'account_age']);
    expect(result.totals.sellers).toBe('1-19');
    expect(result.dimensions.country.groups[0].status).toBe('ok');   // 30 checks, 6 distinct subjects
  });
});
