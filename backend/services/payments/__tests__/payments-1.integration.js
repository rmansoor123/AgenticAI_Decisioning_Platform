// backend/services/payments/__tests__/payments-1.integration.js
/**
 * Payments P1 on the production stack: Postgres with migration 026 (and 022 for the ATO linkage source), real Kafka, the
 * gateway STOPPED (own consumer group). One simulator run (60 accounts, 5 existing sellers as merchants, 3 days of history,
 * 30 live minutes, all six patterns; ato_linked_spend only when ATO detection has flagged infrastructure in the last 7 days)
 * under a TEST-ONLY hash key (hashes never collide with live ones) is produced to payments.checkout / payments.issuer and
 * ingested. Asserts: every checkout scored and merged with its issuer result; live p95 < 50 ms; re-delivery deduped; keyed
 * hashes only at rest; risk events high/critical only with the whitelisted payload; open routes carry no ids; the admin
 * route is masked; nothing reached the WebSocket bus; policies / containment / controls and eight production tables
 * unchanged; cleanup to zero rows. Free: no LLM. This file reads ground truth (tests are outside the label wall).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import express from 'express';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createKeyedHasher, KEYED_HASH_RE } from '../../../agents/core/payment-risk/hashing.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { PAYMENTS_TABLES } from '../tables.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsRiskRouter } from '../api.js';
import { CheckoutStore, ScoreStore, CardStore } from '../stores.js';
import { CHECKOUT_TOPIC } from '../constants.js';
import { planRun } from '../simulator/plan.js';
import { selectMerchants, writeRun } from '../simulator/runner.js';
import { resolveAtoLinkedIps } from '../simulator/ato-linkage-source.js';
import { readFileSync } from 'fs';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { assertGatewayStopped } from './helpers/gateway-guard.js';
import { simRunIdFor } from '../simulator/ids.js';
import { snapshotSafety, countTables, stripProductionEvidence } from '../../ato/__tests__/helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = Number(process.env.PAYMENTS_IT_SEED ?? 1616);   // 0-9999 (run ids stay under 13 digits in a row); 13b uses 1616 / 1617
if (!Number.isInteger(SEED) || SEED < 0 || SEED > 9999) throw new Error('PAYMENTS_IT_SEED must be an integer 0-9999');
const ANCHOR_MS = Math.floor(Date.now() / 60000) * 60000;
const RUN_ID = simRunIdFor(SEED, ANCHOR_MS);   // the CLI's run id format
const BINS = JSON.parse(readFileSync(new URL('../config/synthetic-bins.json', import.meta.url), 'utf8')).bins.map(b => b.bin);
const BIN_LEAK = new RegExp(`(?<![\\d.])(${BINS.join('|')})(?![\\d.])`);
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const GROUP = `payments-ingestion-it-${tag}`;
const TEST_SECRET = randomBytes(32).toString('hex');
const TOKEN = `it-${randomBytes(8).toString('hex')}`;
const OTHER_TABLES = ['sellers', 'payments', 'buyer_checks', 'transactions', 'cases', 'seller_risk_profiles', 'auth_events', 'ato_actions'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const bus = [];
let streaming, ing, plan, before, countsBefore, unsubscribe, server, base, cleaned = false;

async function waitReady(ingestion, ms = 45000) {
  const end = Date.now() + ms;
  for (const { group } of ingestion.groups) {
    for (;;) {
      if (Date.now() > end) throw new Error(`consumer group ${GROUP} did not become Stable`);
      const consumer = group._kafkaConsumer;
      if (consumer) { try { const g = await consumer.describeGroup(); if (g?.state === 'Stable' && g.members?.length) break; } catch { /* forming */ } }
      await sleep(500);
    }
  }
  await sleep(2000);
}
const runCheckouts = async () => (await new CheckoutStore({ getDb: getDbOps }).listByRun(RUN_ID)).filter(c => c.ts);

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('payments-1.integration requires DB_BACKEND=postgres');
  for (const t of Object.keys(PAYMENTS_TABLES)) await db().count(t);   // throws if 026 is missing
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('payments-1.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  await assertGatewayStopped({ streaming, suite: 'payments-1.integration' });   // P3 final review I1: fail fast, before anything is produced
  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });
  ing = createPaymentsIngestion({ getDb: getDbOps, secret: TEST_SECRET, groupId: GROUP, log: (m) => console.warn(m) });
  await ing.start({ streaming });
  await waitReady(ing);
  const anchorMs = ANCHOR_MS;
  const merchants = await selectMerchants({ getDb: getDbOps, count: 5, seed: SEED });
  const atoLinked = await resolveAtoLinkedIps({ getDb: getDbOps, nowMs: anchorMs });
  plan = planRun({ runId: RUN_ID, seed: SEED, hasher: createKeyedHasher(TEST_SECRET), merchants, buyers: 60, anchorMs, minutes: 30, historyDays: 3, atoLinked });
  await writeRun({ plan, getDb: getDbOps, produce: (topic, key, value) => streaming.produce(topic, key, value) });
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    const rows = await runCheckouts();
    if (rows.length >= plan.counts.checkouts && rows.every(r => r.issuer)) break;
    await sleep(2000);
  }
  const app = express();
  app.use('/p', createPaymentsRiskRouter({ getDb: getDbOps, getRuntime: () => ({ ingestionStatus: { enabled: true, reason: null }, ingestion: ing }), adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
}, 300000);

afterAll(async () => {
  try { await ing?.stop(); } catch (err) { console.warn(`[payments-1] stop failed: ${err?.code || err?.message}`); }
  if (!cleaned) { try { await sleep(1000); await cleanupRun({ getDb: getDbOps, runId: RUN_ID }); } catch (err) { console.warn(`[payments-1] safety-net cleanup failed: ${err?.code || err?.message}`); } }
  unsubscribe?.();
  server?.close();
});

const get = (path, token) => fetch(`${base}${path}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));

describe('Payments P1 on the production stack', () => {
  it('every checkout is scored and merged with its issuer result; live p95 < 50 ms', async () => {
    const rows = await runCheckouts();
    expect(rows.length).toBe(plan.counts.checkouts);
    expect(rows.every(r => r.issuer)).toBe(true);
    expect((await new ScoreStore({ getDb: getDbOps }).listByRun(RUN_ID)).length).toBe(plan.counts.checkouts);
    const s = ing.status();
    console.log(`[payments-1] ingested ${s.ingested}, issuer ${s.issuerIngested}+${s.issuerPending} pending-first, scoring p50 ${s.latencyMs.p50} ms p95 ${s.latencyMs.p95} ms, linkage unavailable ${s.linkageUnavailable}, patterns ${plan.patterns.join(',')}, skipped ${JSON.stringify(plan.skipped)}`);
    expect(s.rejected).toBe(0);
    expect(s.latencyMs.p95).toBeLessThan(50);
    const stored = (await new ScoreStore({ getDb: getDbOps }).listByRun(RUN_ID)).map(x => x.computedMs).filter(Number.isFinite).sort((a, b) => a - b);
    if (stored.length) {
      const p95 = stored[Math.min(stored.length - 1, Math.ceil(stored.length * 0.95) - 1)];
      console.log(`[payments-1] stored computedMs p95 ${p95} ms over ${stored.length} scores`);
      expect(p95).toBeLessThan(50);
    }
  });
  it('re-delivery is deduped', async () => {
    const dupBefore = ing.status().duplicates;
    const replay = plan.events.slice(0, 10);
    for (const e of replay) await streaming.produce(e.topic, e.key, e.value);
    const end = Date.now() + 60000;
    while (ing.status().duplicates < dupBefore + replay.length && Date.now() < end) await sleep(1000);
    expect(ing.status().duplicates).toBeGreaterThanOrEqual(dupBefore + replay.length);
    expect((await runCheckouts()).length).toBe(plan.counts.checkouts);
  });
  it('stores keyed hashes only: no raw IP, device fingerprint or PAN-like value at rest', async () => {
    const rows = [...await new CheckoutStore({ getDb: getDbOps }).listByRun(RUN_ID), ...await new ScoreStore({ getDb: getDbOps }).listByRun(RUN_ID), ...await new CardStore({ getDb: getDbOps }).listByRun(RUN_ID)];
    const json = JSON.stringify(rows);
    for (const e of plan.events.filter(x => x.topic === CHECKOUT_TOPIC)) { expect(json).not.toContain(`"${e.value.ip}"`); expect(json).not.toContain(e.value.device.fingerprint); }
    for (const r of rows) expect(findPanLike(r)).toBeNull();
    expect(IPV4.test(json)).toBe(false);
    for (const e of plan.events.filter(x => x.topic === CHECKOUT_TOPIC)) expect(json).not.toContain(e.value.ip);
    for (const c of await runCheckouts()) { expect(c.deviceKey).toMatch(KEYED_HASH_RE); expect(c.ipKey).toMatch(KEYED_HASH_RE); }
  });
  it('risk events: high/critical only, whitelisted payload, run-tagged', async () => {
    const events = (await queryAllByRun(getDbOps(), 'risk_events', RUN_ID)).filter(r => r.domain === 'payments');
    const scores = new Map((await new ScoreStore({ getDb: getDbOps }).listByRun(RUN_ID)).map(s => [s.checkoutId, s]));
    for (const r of events) {
      expect(Object.keys(r).sort()).toEqual(['createdAt', 'domain', 'eventId', 'eventType', 'merchantId', 'metadata', 'riskScore', 'runId', 'simulated']);
      expect(['high', 'critical']).toContain(r.metadata.band);
      expect(scores.get(r.metadata.checkoutId)?.band).toBe(r.metadata.band);
      expect(r).toMatchObject({ eventType: 'CHECKOUT_SCORED', simulated: true });
    }
    const highPlus = [...scores.values()].filter(s => s.band === 'high' || s.band === 'critical').length;
    expect(events.length).toBe(highPlus);
    expect(JSON.stringify(events)).not.toMatch(/BYR-|ctok_|cfp_|adr_|dvk_|ipk_/);
  });
  it('open routes carry no ids; the admin route needs the token and is masked', async () => {
    const LEAK = new RegExp(`CHK-|BYR-|ctok_|cfp_|adr_|dvk_|ipk_|dfp_|SLR-|${BIN_LEAK.source}`);
    const overview = await get('/p/overview?hours=720');
    expect(overview.status).toBe(200);
    expect(plan.counts.checkouts).toBeGreaterThan(0);
    expect(overview.body.data.scores.scored).toBeGreaterThanOrEqual(plan.counts.checkouts);   // real data in the window, not an empty answer
    expect(JSON.stringify(overview.body)).not.toMatch(LEAK);
    expect(JSON.stringify((await get('/p/status')).body)).not.toMatch(LEAK);
    expect(JSON.stringify((await get('/p/status')).body)).not.toContain(TEST_SECRET);
    expect(JSON.stringify((await get('/p/status')).body)).not.toContain(ing.status().keyId);   // the key id is withheld from the open route
    expect(JSON.stringify(overview.body)).not.toMatch(IPV4);
    expect((await get('/p/checkouts')).status).toBe(401);
    const admin = await get('/p/checkouts?hours=720&limit=200', TOKEN);
    expect(admin.status).toBe(200);
    expect(admin.body.data.checkouts.length).toBeGreaterThan(0);
    expect(JSON.stringify(admin.body)).not.toMatch(IPV4);
    expect(admin.body.data.checkouts.some(c => /^BYR-…/.test(c.buyer))).toBe(true);
    expect(admin.body.data.checkouts.every(c => c.buyer === null || /^BYR-…[A-Za-z0-9]{2,4}$/.test(c.buyer))).toBe(true);
    expect(admin.body.data.checkouts.every(c => /^(•••• \d{4}|••••)$/.test(c.card.last4))).toBe(true);
    expect(JSON.stringify(admin.body)).not.toMatch(BIN_LEAK);
    // last4 is shown masked by design (asserted above); these keys must never reach the admin body
    expect(JSON.stringify(admin.body)).not.toMatch(/"(bin|cardToken|cardFingerprint|shippingHash|billingHash|deviceKey|ipKey)"/);
    expect(JSON.stringify(admin.body)).not.toMatch(/ctok_|cfp_|adr_|dvk_|ipk_|dfp_|BYR-[A-P]{10}/);
  });
  it('nothing reached the WebSocket bus', () => {
    const json = JSON.stringify(bus);
    expect(json).not.toMatch(/payments[.:](checkout|issuer|disputes)/);
    expect(json).not.toContain(RUN_ID);
    for (const e of plan.events.slice(0, 200)) { expect(json).not.toContain(e.value.checkoutId); expect(json).not.toContain(e.value.buyerId); }
  });
  it('safety state and production tables unchanged', async () => {
    const now = await snapshotSafety(db());
    expect(stripProductionEvidence(now.policies)).toEqual(stripProductionEvidence(before.policies));   // the stopped gateway runs no demoter; stripped as ATO-4 does
    expect(now.modes).toBe(before.modes);
    expect(now.manifests).toBe(before.manifests);
    expect(now.controls).toBe(before.controls);
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
  });
  it('cleanup leaves zero rows of the run (risk events included)', async () => {
    await ing.stop();
    await sleep(1000);
    expect(plan.counts.checkouts).toBeGreaterThan(0);
    const pre = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    for (const t of ['pay_cards', 'pay_checkouts', 'pay_scores', 'pay_ground_truth', 'risk_events']) expect(pre[t], `${t} rows before cleanup`).toBeGreaterThan(0);
    const deleted = await cleanupRun({ getDb: getDbOps, runId: RUN_ID });
    console.log(`[payments-1] cleanup ${JSON.stringify(deleted)}`);
    cleaned = true;
    expect(deleted).toEqual(pre);
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(Object.keys(left).sort()).toEqual(['cases', 'financial_ledger', 'pay_actions', 'pay_campaigns', 'pay_cards', 'pay_checkouts', 'pay_dispute_evidence', 'pay_disputes', 'pay_ground_truth', 'pay_holds', 'pay_losses', 'pay_scores', 'risk_events']);
    expect(Object.values(left).every(n => n === 0)).toBe(true);
    // independent of cleanup.js: query every pay_* table and the payments risk events directly
    for (const t of Object.keys(PAYMENTS_TABLES)) expect((await queryAllByRun(getDbOps(), t, RUN_ID)).length).toBe(0);
    expect((await queryAllByRun(getDbOps(), 'risk_events', RUN_ID)).filter(r => r.domain === 'payments').length).toBe(0);
    const after = await snapshotSafety(db());   // cleanup touched no policy, containment or control either
    expect(stripProductionEvidence(after.policies)).toEqual(stripProductionEvidence(before.policies));
    expect(after.modes).toBe(before.modes);
    expect(after.manifests).toBe(before.manifests);
    expect(after.controls).toBe(before.controls);
  });
});
