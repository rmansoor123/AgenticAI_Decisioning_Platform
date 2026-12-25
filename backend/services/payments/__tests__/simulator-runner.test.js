// R4: writeRun (labels then Kafka in plan order), merchant selection, the read-only linkage source, cleanup to zero rows.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { planRun } from '../simulator/plan.js';
import { selectMerchants, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';
import { resolveAtoLinkedIps } from '../simulator/ato-linkage-source.js';
import { summarizeRun } from '../simulator/report.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { TEST_KEY } from './helpers/events.js';
import path from 'path';
import { readFileSync } from 'fs';
import { BACKEND, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const ANCHOR = Date.parse('2026-12-10T12:00:00.000Z');
async function seededDb() {
  const db = fakeQueryDb();
  for (let i = 0; i < 12; i++) await db.insert('sellers', 'seller_id', `SLR-R${i}`, { sellerId: `SLR-R${i}` });
  await db.insert('auth_events', 'event_id', 'AEV-1', { eventId: 'AEV-1', ip: '198.19.1.1', ts: '2026-12-08T00:00:00.000Z', networkType: 'hosting', geo: { country: 'NL' }, score: { band: 'high', value: 85 } });
  await db.insert('auth_events', 'event_id', 'AEV-2', { eventId: 'AEV-2', ip: '198.19.1.2', ts: '2026-12-08T00:00:00.000Z', networkType: 'vpn', geo: { country: 'DE' }, score: { band: 'grey', value: 40 } });
  return db;
}

describe('runner', () => {
  it('selects merchants deterministically from existing sellers and refuses too few', async () => {
    const db = await seededDb();
    const a = await selectMerchants({ getDb: () => db, count: 5, seed: 1 });
    expect(a).toHaveLength(5);
    expect(await selectMerchants({ getDb: () => db, count: 5, seed: 1 })).toEqual(a);
    await expect(selectMerchants({ getDb: () => db, count: 50, seed: 1 })).rejects.toMatchObject({ code: 'not_enough_merchants' });
    expect(db.calls.filter(c => c.op === 'insert' && c.table === 'sellers')).toHaveLength(12);   // only the seeding above: sellers are read-only
  });
  it('the linkage source returns high-band ATO IPs only, read-only, and [] without the table', async () => {
    const db = await seededDb();
    expect(await resolveAtoLinkedIps({ getDb: () => db, nowMs: ANCHOR })).toEqual([{ ip: '198.19.1.1', networkType: 'hosting', country: 'NL' }]);
    const missing = { query: async () => { throw Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }); } };
    expect(await resolveAtoLinkedIps({ getDb: () => missing, nowMs: ANCHOR })).toEqual([]);
  });
  it('writes labels, produces every event in plan order, and cleanup leaves zero rows of the run (risk events included)', async () => {
    const db = await seededDb();
    const getDb = () => db;
    const merchants = await selectMerchants({ getDb, count: 6, seed: 3 });
    const plan = planRun({ runId: 'PSIM-3_20261210T1200', seed: 3, hasher: createKeyedHasher(TEST_KEY), merchants, buyers: 60, anchorMs: ANCHOR, minutes: 30, historyDays: 3, atoLinked: await resolveAtoLinkedIps({ getDb, nowMs: ANCHOR }) });
    const produced = [];
    const r = await writeRun({ plan, getDb, produce: async (topic, key, value) => { produced.push({ topic, key, value }); } });
    expect(r).toEqual({ produced: plan.events.length, labels: plan.labels.length });
    expect(produced).toEqual(plan.events);
    const ing = createPaymentsIngestion({ getDb, secret: TEST_KEY, log: () => {}, clock: () => ANCHOR });
    for (const e of produced) await ing.ingest(e.topic, e.value);
    expect(ing.status().rejected).toBe(0);
    await db.insert('risk_events', 'event_id', 'RE-OTHER', { eventId: 'RE-OTHER', domain: 'ato', runId: 'PSIM-3_20261210T1200', simulated: true });   // another domain: untouched
    const before = await countRunRows({ getDb, runId: plan.runId });
    expect(before.pay_checkouts).toBe(plan.counts.checkouts);
    expect(before.pay_ground_truth).toBe(plan.labels.length);
    const summary = await summarizeRun({ getDb, runId: plan.runId });
    expect(summary.scored).toBe(plan.counts.checkouts);
    expect(JSON.stringify(summary)).not.toMatch(/BYR-|CHK-|ctok_|cfp_|adr_/);
    const deleted = await cleanupRun({ getDb, runId: plan.runId });
    expect(deleted.pay_checkouts).toBe(plan.counts.checkouts);
    expect(Object.values(await countRunRows({ getDb, runId: plan.runId })).every(n => n === 0)).toBe(true);
    expect(await db.getById('risk_events', 'event_id', 'RE-OTHER')).not.toBeNull();
    expect(RUN_TABLES.map(t => t[0])).toEqual(['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'risk_events', 'pay_actions', 'pay_holds', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses']);
  });
  it('refuses to delete anything when a non-simulated row carries the run tag; reports stuck rows', async () => {
    const db = fakeQueryDb();
    await db.insert('pay_checkouts', 'checkout_id', 'CHK-X-1', { checkoutId: 'CHK-X-1', runId: 'PSIM-X', simulated: true });
    await db.insert('pay_scores', 'checkout_id', 'CHK-X-2', { checkoutId: 'CHK-X-2', runId: 'PSIM-X', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-X' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(db.tables.get('pay_checkouts').size).toBe(1);
    const sticky = fakeQueryDb();
    await sticky.insert('pay_cards', 'card_token', 'ctok_a', { cardToken: 'ctok_a', runId: 'PSIM-Y', simulated: true });
    sticky.delete = async () => {};
    await expect(cleanupRun({ getDb: () => sticky, runId: 'PSIM-Y' })).rejects.toMatchObject({ code: 'cleanup_stuck' });
    await expect(cleanupRun({ getDb: () => sticky, runId: 'bad id' })).rejects.toThrow(/invalid runId/);
  });
  it('derives linkage only from the stored ATO detection band: labels and simulator fields never matter', async () => {
    const db = fakeQueryDb();
    await db.insert('auth_events', 'event_id', 'A1', { eventId: 'A1', ip: '198.19.2.1', ts: '2026-12-09T00:00:00.000Z', networkType: 'vpn', geo: { country: 'US' }, score: { band: 'low', value: 5 }, scenario: 'takeover', label: 'malicious' });
    await db.insert('auth_events', 'event_id', 'A2', { eventId: 'A2', ip: '198.19.2.2', ts: '2026-12-09T00:00:00.000Z', networkType: 'bogus', geo: { country: 'usa' }, score: { band: 'high', value: 80 } });
    await db.insert('auth_events', 'event_id', 'A3', { eventId: 'A3', ip: 'not-an-ip', ts: '2026-12-09T00:00:00.000Z', score: { band: 'high', value: 80 } });
    await db.insert('auth_events', 'event_id', 'A4', { eventId: 'A4', ip: '198.19.2.4', ts: '2026-11-01T00:00:00.000Z', score: { band: 'high', value: 80 } });   // outside the 7-day window
    await db.insert('ato_ground_truth', 'label_id', 'L1', { labelId: 'L1', ip: '198.19.2.1', scenario: 'takeover' });
    const before = db.calls.length;
    expect(await resolveAtoLinkedIps({ getDb: () => db, nowMs: ANCHOR })).toEqual([{ ip: '198.19.2.2', networkType: null, country: null }]);
    expect(db.calls.slice(before).every(c => c.op === 'query' && c.table === 'auth_events')).toBe(true);   // read-only, auth_events only
  });
  it('the linkage source reuses the core IPv4 pattern and never reaches ATO ground truth (label wall)', () => {
    const file = path.join(BACKEND, 'services/payments/simulator/ato-linkage-source.js');
    const src = readFileSync(file, 'utf8');
    expect(src).toMatch(/IPV4_RE[^;]*from '..\/..\/..\/agents\/core\/payment-risk\/event-schema\.js'/);
    expect(src).not.toMatch(/\\d\{1,3\}|25\[0-5\]/);
    expect(src).not.toMatch(/ato_ground_truth|ground-truth/);
    const seen = new Set();
    const visit = (f) => { if (seen.has(f)) return; seen.add(f); for (const s of findImports(readFileSync(f, 'utf8'))) { const to = resolveImport(f, s); if (to) visit(/\.(js|json)$/.test(to) ? to : `${to}.js`); } };
    visit(file);
    expect([...seen].filter(f => /ground-truth-store/.test(f))).toEqual([]);
  });
  it('cleanup deletes more than a thousand rows of the run (exhaustive), and refuses a non-simulated risk event carrying the tag', async () => {
    const db = fakeQueryDb({ recordCalls: false });
    for (let i = 0; i < 1100; i++) await db.insert('pay_scores', 'checkout_id', `CHK-B-${i}`, { checkoutId: `CHK-B-${i}`, runId: 'PSIM-B', simulated: true });
    const deleted = await cleanupRun({ getDb: () => db, runId: 'PSIM-B' });
    expect(deleted.pay_scores).toBe(1100);
    expect(db.tables.get('pay_scores').size).toBe(0);
    await db.insert('pay_checkouts', 'checkout_id', 'CHK-B-1', { checkoutId: 'CHK-B-1', runId: 'PSIM-B', simulated: true });
    await db.insert('risk_events', 'event_id', 'RE-REAL', { eventId: 'RE-REAL', domain: 'payments', runId: 'PSIM-B', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-B' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(db.tables.get('pay_checkouts').size).toBe(1);
  });
});
