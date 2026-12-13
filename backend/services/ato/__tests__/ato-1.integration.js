// backend/services/ato/__tests__/ato-1.integration.js
/**
 * ATO-1 on the production stack: Postgres with migration 022, real Kafka (auth.events). The gateway must be STOPPED:
 * this suite runs its own ingestion on a unique consumer group. Free: no LLM call.
 * Writes one simulator run (8 free sellers, 6 days of history, 30 live minutes, all five campaigns) and deletes it by
 * runId at the end, asserting zero rows remain in every identity table and in ato_ground_truth (R2).
 * The append-only journal guard is exercised on real Postgres inside one transaction that is always rolled back.
 * No policy, containment or control change; no other production table changes (both snapshotted and compared).
 * This file imports the ground-truth module to assert the labels: it sits under __tests__/, which the label wall does
 * not scan (tests are not detection code).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import express from 'express';
import pg from 'pg';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { getThresholdManager } from '../../../agents/core/threshold-manager.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { DeviceStore, deviceIdFor } from '../../../agents/core/account-security/devices.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { FEATURES_VERSION, SCORED_TYPES } from '../../../agents/core/account-security/features.js';
import { bandFor, bandsFromThresholds } from '../../../agents/core/account-security/scorer.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { ATO_TABLES } from '../tables.js';
import { createAtoIngestion } from '../ingestion.js';
import { ACTIVE_WEIGHTS_FILE, ATO_AGENT_ID, ATO_WEIGHTS } from '../scoring.js';
import { createAtoSecurityRouter } from '../api.js';
import { ACCOUNT_FIELD, AUTH_TOPIC } from '../constants.js';
import { planRun } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { reportRun } from '../simulator/report.js';
import { GroundTruthStore, ATTACK_TYPES } from '../simulator/ground-truth-store.js';

const tag = randomBytes(3).toString('hex');
const SEED = parseInt(tag, 16);
const RUN_ID = `SIM-IT-${tag}`;
const GROUP = `ato-ingestion-it-${tag}`;
const KAFKA_GROUP = `${GROUP}-${AUTH_TOPIC.replace(/\./g, '-')}`;
const GUARD_ID = `JRN-IT-GUARD-${tag}`;
const GUARD_SIM_ID = `JRN-IT-GUARD-SIM-${tag}`;
const ADMIN_TOKEN = `ato-it-${randomBytes(12).toString('hex')}`;   // local test router only (never the real admin token)
const PROBE_TYPE = `ato-it:probe-${tag}`;
const CHANGE_TYPES = new Set(['EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET', 'BANK_CHANGED']);
const PRODUCTION_TABLES = ['sellers', 'ato_events', 'profile_updates', 'risk_events', 'seller_risk_profiles', 'cases', 'payouts'];
const ZERO_ROWS = { auth_events: 0, auth_sessions: 0, auth_devices: 0, account_change_journal: 0, seller_identities: 0, ato_ground_truth: 0, ato_actions: 0, kill_chain_states: 0, step_up_challenges: 0, ato_payout_holds: 0, ip_reputation: 0 };
// Strings that only ground truth carries: label/campaign ids, label fields, attack-type vocabulary.
const LABEL_MARKERS = ['attackType', 'campaignId', 'labelId', 'stagesReached', 'ato_ground_truth', 'GT-CMP-', `CMP-${RUN_ID}`, ...ATTACK_TYPES];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();

let streaming, ing, kafkaConsumer, plan, ingested, unsubscribe, server, base, liveBands;
const busEvents = [];
let modesBefore, manifestsBefore, controlsBefore, countsBefore;

const snapshot = async () => ({
  modes: JSON.stringify((await db().getAll('safety_policies', 1000, 0)).map(r => [r.data.policyId, r.data.mode]).sort()),
  manifests: JSON.stringify((await db().getAll('capability_manifests', 500, 0)).map(r => [r.agent_id, r.data.mode]).sort()),
  controls: JSON.stringify((await db().getById('safety_controls', 'control_id', 'global'))?.data ?? null)
});
const counts = async () => Object.fromEntries(await Promise.all(PRODUCTION_TABLES.map(async t => [t, await db().count(t)])));
const markersIn = (json) => LABEL_MARKERS.filter(m => json.includes(m));
const get = async (path, admin = false) => {
  const res = await fetch(base + path, { headers: admin ? { 'X-Safety-Admin-Token': ADMIN_TOKEN } : {} });
  return { status: res.status, text: await res.text() };
};

/** New group, fromBeginning: false: wait until it is Stable so the first produce is not missed (scanners-b2b pattern).
 *  consumerReady (F2) turns true once the engine has connected and subscribed the KafkaJS consumer. */
async function waitForConsumerReady(ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const consumer = ing.status().consumerReady ? ing.group?._kafkaConsumer : null;
    if (consumer) {
      try {
        const g = await consumer.describeGroup();
        if (g?.state === 'Stable' && g.members?.length > 0) { await sleep(2000); return; }
      } catch { /* group still forming */ }
    }
    await sleep(500);
  }
  throw new Error(`Kafka consumer group ${KAFKA_GROUP} did not become Stable within ${ms} ms`);
}

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('ato-1.integration requires DB_BACKEND=postgres');
  for (const t of Object.keys(ATO_TABLES)) await db().count(t);   // throws if migration 022 is missing
  ({ modes: modesBefore, manifests: manifestsBefore, controls: controlsBefore } = await snapshot());
  countsBefore = await counts();
  liveBands = bandsFromThresholds(getThresholdManager().getThresholds(ATO_AGENT_ID));

  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('ato-1.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  unsubscribe = getEventBus().subscribe('*', (event) => { busEvents.push(event); });
  getEventBus().publish(PROBE_TYPE, { probe: tag });   // proves the subscription sees events (the leak check is not vacuous)

  ing = createAtoIngestion({ getDb: getDbOps, groupId: GROUP, log: (m) => console.warn(m) });
  await ing.start({ streaming });
  await waitForConsumerReady();
  kafkaConsumer = ing.group._kafkaConsumer;   // kept for afterAll: stop() releases the group handle

  const sellers = await selectSellers({ getDb: getDbOps, count: 8, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, sellers, anchorMs: Math.floor(Date.now() / 60000) * 60000, minutes: 30, historyDays: 6 });
  await writeRun({ plan, getDb: getDbOps, produce: (t, k, v) => streaming.produce(t, k, v) });

  const events = new EventStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD });
  const end = Date.now() + 240000;
  do {
    ingested = await events.listByRun(RUN_ID, plan.events.length + 10);
    if (ingested.length >= plan.events.length) break;
    await sleep(1000);
  } while (Date.now() < end);

  // The security API exactly as the gateway mounts it, on an ephemeral local port, with a test-only admin token.
  const runtime = { ingestionStatus: { enabled: true, reason: null }, ingestion: ing, schedulerStatus: { enabled: false, reason: 'disabled_by_env' }, scheduler: null };
  const app = express();
  app.use('/api/ato/security', createAtoSecurityRouter({ getDb: getDbOps, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN_TOKEN }) }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/ato/security`;
}, 360000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[ato-1 cleanup] ${what} failed:`, String(err?.code || err?.message || err).slice(0, 200));
  try { unsubscribe?.(); } catch (err) { warn('unsubscribe')(err); }
  try { if (server) await new Promise((resolve) => server.close(resolve)); } catch (err) { warn('api server')(err); }
  try { await ing?.stop(); } catch (err) { warn('ingestion stop')(err); }
  try {
    if (kafkaConsumer) await kafkaConsumer.disconnect();
    if (streaming?.admin?.deleteGroups) await streaming.admin.deleteGroups([KAFKA_GROUP]);
  } catch (err) { warn('kafka consumer group')(err); }
  try {   // safety net: the last test cleans up and asserts; this only acts if it did not
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    if (Object.values(left).some(n => n > 0)) { await cleanupRun({ getDb: getDbOps, runId: RUN_ID }); console.warn(`[ato-1 cleanup] safety-net cleanup of ${RUN_ID}`); }
  } catch (err) { warn('run cleanup')(err); }
});

describe('ATO-1 on the real stack', () => {
  it('ingestion consumed every simulated event from Kafka; each is stored once', () => {
    expect(plan.events.length).toBeGreaterThan(100);
    expect(plan.skipped).toEqual([]);
    expect(ingested.length).toBe(plan.events.length);
    expect(new Set(ingested.map(e => e.eventId))).toEqual(new Set(plan.events.map(e => e.eventId)));
    expect(ing.status()).toMatchObject({ topic: AUTH_TOPIC, groupId: GROUP, consumerReady: true, consuming: true, ingested: plan.events.length, failed: 0, rejected: 0 });
  });

  it('every row is tagged; scored types carry the versioned score with ThresholdManager bands; raw fingerprints are never stored', async () => {
    for (const e of ingested) {
      expect(e).toMatchObject({ runId: RUN_ID, simulated: true });
      expect(e).not.toHaveProperty('deviceFingerprint');
      if (SCORED_TYPES.has(e.type)) {
        expect(e.score).toMatchObject({ weightsVersion: ATO_WEIGHTS.version, featuresVersion: FEATURES_VERSION, bands: liveBands });
        expect(e.score.value).toBeGreaterThanOrEqual(0);
        expect(e.score.value).toBeLessThanOrEqual(100);
        expect(e.score.band).toBe(bandFor(e.score.value, e.score.critical.length > 0, e.score.bands));
      } else {
        expect(e.score).toBeNull();
      }
    }
    expect(ingested.filter(e => e.score).length).toBeGreaterThan(50);
    expect(`${ATO_WEIGHTS.version}.json`).toBe(ACTIVE_WEIGHTS_FILE);   // the active weights (Task 4 adoption rule), not a literal
    console.log(`[ato-1] ${RUN_ID}: bands from ThresholdManager ${ATO_AGENT_ID}: ${JSON.stringify(liveBands)}`);
    const fingerprints = [...new Set(plan.events.map(e => e.deviceFingerprint).filter(Boolean))];
    expect(fingerprints.length).toBeGreaterThan(8);
    const stored = JSON.stringify([
      ingested,
      await queryAllByRun(db(), 'auth_devices', RUN_ID),
      await queryAllByRun(db(), 'auth_sessions', RUN_ID)
    ]);
    expect(fingerprints.filter(fp => stored.includes(fp))).toEqual([]);
    const byId = new Map(plan.events.map(e => [e.eventId, e]));
    for (const e of ingested) {
      const src = byId.get(e.eventId);
      expect(e.deviceId).toBe(src.deviceFingerprint ? deviceIdFor(src.sellerId, src.deviceFingerprint) : null);
    }
  });

  it('sessions, devices, identities, IP reputation and the change journal were written; ground truth covers all five attack types', async () => {
    const changes = plan.events.filter(e => CHANGE_TYPES.has(e.type));
    expect(changes.length).toBeGreaterThan(0);
    const journal = await queryAllByRun(db(), 'account_change_journal', RUN_ID);
    expect(journal).toHaveLength(changes.length);
    expect(new Set(journal.map(j => j.sourceEventId))).toEqual(new Set(changes.map(e => e.eventId)));
    expect(journal.every(j => j.simulated === true && j.entryId === `JRN-${j.sourceEventId}`)).toBe(true);
    const rows = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(rows.auth_events).toBe(plan.events.length);
    expect(rows.auth_sessions).toBe(new Set(plan.events.filter(e => e.type === 'LOGIN_SUCCESS' && e.sessionId).map(e => e.sessionId)).size);
    expect(rows.auth_devices).toBe(new Set(plan.events.filter(e => e.deviceFingerprint).map(e => deviceIdFor(e.sellerId, e.deviceFingerprint))).size);
    expect(rows.seller_identities).toBe(8);
    expect(rows.ip_reputation).toBe(plan.ipReputation.length);
    const labels = await new GroundTruthStore({ getDb: getDbOps }).listByRun(RUN_ID);
    expect(labels).toHaveLength(plan.labels.length);
    expect(new Set(labels.map(l => l.attackType))).toEqual(new Set(ATTACK_TYPES));
    expect(rows.ato_ground_truth).toBe(plan.labels.length);
  });

  it('re-delivery is idempotent: an already-ingested event is a duplicate and changes nothing', async () => {
    const login = plan.events.find(e => e.type === 'LOGIN_SUCCESS' && e.deviceFingerprint);
    const stored = ingested.find(e => e.eventId === login.eventId);
    const devices = new DeviceStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD });
    const before = await devices.get(stored.deviceId);
    expect(before).toMatchObject({ deviceId: stored.deviceId, runId: RUN_ID });
    expect(await ing.ingest(login)).toEqual({ status: 'duplicate', eventId: login.eventId });
    expect(await devices.get(stored.deviceId)).toEqual(before);
    expect(await countRunRows({ getDb: getDbOps, runId: RUN_ID })).toMatchObject({ auth_events: plan.events.length });
  });

  it('scores are reported per attack and for benign traffic; every attack reaches at least grey; the session hijack is always high', () => {
    const r = reportRun(plan, ingested);
    console.log(`[ato-1] ${RUN_ID}: benign ${JSON.stringify(r.benign)}; attacks ${JSON.stringify(r.byAttack)}; labels ${JSON.stringify(r.labels.map(l => [l.attackType, l.maxScore, l.maxBand]))}; live scoring p50 ${r.latencyMs.p50} ms p95 ${r.latencyMs.p95} ms (${r.latencyMs.samples})`);
    expect(r.ingested).toBe(plan.events.length);
    expect(r.labels.length).toBeGreaterThanOrEqual(ATTACK_TYPES.length);
    const hijacks = r.labels.filter(l => l.attackType === 'session_hijack');
    expect(hijacks.length).toBeGreaterThan(0);
    for (const h of hijacks) expect(h.maxBand).toBe('high');   // critical factor: in-session device switch
    expect(r.labels.filter(l => l.maxBand !== 'grey' && l.maxBand !== 'high').map(l => l.attackType)).toEqual([]);
    expect(r.benign.low + r.benign.grey + r.benign.high).toBeGreaterThan(0);
  });

  it('the security API never exposes ground truth; admin views mask contact and bank values', async () => {
    const overview = await get('/overview?hours=168');
    expect(overview.status).toBe(200);
    const o = JSON.parse(overview.text).data;
    expect(o.events).toBeGreaterThanOrEqual(o.truncated ? 1 : plan.events.length);   // 168 h covers the 6-day history
    expect(o.weightsVersions[ATO_WEIGHTS.version]).toBeGreaterThan(0);
    const status = await get('/status');
    expect(status.status).toBe(200);
    expect(JSON.parse(status.text).data.ingestion).toMatchObject({ enabled: true, groupId: GROUP });
    const target = plan.labels.find(l => l.attackType === 'phishing').sellerId;
    const admin = [await get('/events?hours=168&limit=500', true), await get('/sellers?hours=168&limit=200', true), await get(`/sellers/${target}/timeline`, true)];
    for (const a of admin) expect(a.status).toBe(200);
    expect(JSON.parse(admin[2].text).data.events.length).toBeGreaterThan(0);
    for (const res of [overview, status, ...admin]) expect(markersIn(res.text)).toEqual([]);
    const secrets = new Set();
    for (const idt of plan.identities) { secrets.add(idt.email); secrets.add(idt.phone); secrets.add(idt.bank.token); }
    for (const e of plan.events.filter(x => CHANGE_TYPES.has(x.type) && x.change)) {
      const after = e.change.after;
      if (typeof after === 'string') secrets.add(after);
      else if (after?.token) secrets.add(after.token);
    }
    const adminJson = admin.map(a => a.text).join('\n');
    expect([...secrets].filter(Boolean).filter(s => adminJson.includes(s))).toEqual([]);
  });

  it('the journal guard rejects UPDATE, upsert, DELETE and TRUNCATE of a non-simulated row on real Postgres (rolled back, no residue)', async () => {
    const leftover = async () => (await db().raw("SELECT COUNT(*)::int AS n FROM account_change_journal WHERE entry_id IN (?, ?)", [GUARD_ID, GUARD_SIM_ID]))[0].n;
    expect(await leftover()).toBe(0);
    const client = new pg.Client({ connectionString: process.env.POSTGRES_URL || 'postgresql://fraud_user:fraud_pass@localhost:5432/fraud_detection' });
    await client.connect();
    const attempt = async (sql, params = []) => {
      await client.query('SAVEPOINT guard');
      try {
        const res = await client.query(sql, params);
        await client.query('RELEASE SAVEPOINT guard');
        return { ok: true, rowCount: res.rowCount };
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT guard');
        return { ok: false, code: err.code, message: String(err.message) };
      }
    };
    const entry = (id, simulated) => JSON.stringify({ entryId: id, sellerId: `SLR-IT-GUARD-${tag}`, field: 'email', before: null, after: null, actor: 'system', sessionId: null, sourceEventId: null, compensates: null, ts: new Date().toISOString(), simulated });
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query('INSERT INTO account_change_journal (entry_id, data, created_at, updated_at) VALUES ($1, $2::jsonb, NOW(), NOW())', [GUARD_ID, entry(GUARD_ID, false)]);
      const update = await attempt(`UPDATE account_change_journal SET data = data || '{"field":"phone"}'::jsonb WHERE entry_id = $1`, [GUARD_ID]);
      const upsert = await attempt('INSERT INTO account_change_journal (entry_id, data, created_at, updated_at) VALUES ($1, $2::jsonb, NOW(), NOW()) ON CONFLICT (entry_id) DO UPDATE SET data = $2::jsonb, updated_at = NOW()', [GUARD_ID, entry(GUARD_ID, true)]);
      const del = await attempt('DELETE FROM account_change_journal WHERE entry_id = $1', [GUARD_ID]);
      const truncate = await attempt('TRUNCATE account_change_journal');
      expect(update).toMatchObject({ ok: false, code: 'P0001' });
      expect(update.message).toMatch(/append-only \(UPDATE rejected\)/);
      expect(upsert).toMatchObject({ ok: false, code: 'P0001' });
      expect(del).toMatchObject({ ok: false, code: 'P0001' });
      expect(del.message).toMatch(/append-only \(DELETE rejected\)/);
      expect(truncate).toMatchObject({ ok: false, code: 'P0001' });
      expect(truncate.message).toMatch(/append-only \(TRUNCATE rejected\)/);
      const kept = await client.query('SELECT data FROM account_change_journal WHERE entry_id = $1', [GUARD_ID]);
      expect(kept.rows).toHaveLength(1);
      expect(kept.rows[0].data).toMatchObject({ field: 'email', simulated: false });
      // positive control: a simulated row may be deleted (the cleanup path)
      await client.query('INSERT INTO account_change_journal (entry_id, data, created_at, updated_at) VALUES ($1, $2::jsonb, NOW(), NOW())', [GUARD_SIM_ID, entry(GUARD_SIM_ID, true)]);
      expect(await attempt('DELETE FROM account_change_journal WHERE entry_id = $1', [GUARD_SIM_ID])).toEqual({ ok: true, rowCount: 1 });
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end().catch(() => {});
    }
    expect(await leftover()).toBe(0);
  });

  it('nothing reached the WebSocket event bus (auth.events stays private)', () => {
    expect(busEvents.some(e => e.type === PROBE_TYPE)).toBe(true);
    const leaked = busEvents.filter(e => e.type === 'auth:events' || e.metadata?.topic === AUTH_TOPIC || JSON.stringify(e.data ?? null).includes(RUN_ID));
    expect(leaked.map(e => e.type)).toEqual([]);
  });

  it('no policy, containment or control change; no other production table changed', async () => {
    const after = await snapshot();
    expect(after.modes).toBe(modesBefore);
    expect(after.manifests).toBe(manifestsBefore);
    expect(after.controls).toBe(controlsBefore);
    expect(await counts()).toEqual(countsBefore);
  });

  it('cleanup by runId removes every row of the run (R2)', async () => {
    await ing.stop();   // no in-flight ingestion may re-add rows while the run is deleted
    const result = await cleanupRun({ getDb: getDbOps, runId: RUN_ID });
    expect(result).toMatchObject({ auth_events: plan.events.length, seller_identities: 8, ato_ground_truth: plan.labels.length });
    expect(await countRunRows({ getDb: getDbOps, runId: RUN_ID })).toEqual(ZERO_ROWS);
  });
});
