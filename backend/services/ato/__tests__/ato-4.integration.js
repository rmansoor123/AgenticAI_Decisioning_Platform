// backend/services/ato/__tests__/ato-4.integration.js
/**
 * ATO-4 on the production stack: Postgres with migrations 022-025, real Kafka, Redis (CACHE_BACKEND=redis), Neo4j
 * (GRAPH_BACKEND=neo4j), Triton serving ato-risk-v1 (TRITON_URL), the gateway STOPPED (own consumer group). The ATO_PACK
 * rows, TS-ATO-MODEL included, must already exist in shadow (the gateway registers them at boot; 15b boots it once first).
 * One simulator run (16 free sellers, so the takeover ring is planned: preflight A-S2; 6 days of history, 60 live minutes,
 * all five campaigns + takeover_ring) is ingested with:
 *   - the real model step (Triton client, the production timeout formula of boot.js; shadow-scored beside the score);
 *   - real campaign detection: Redis counters and one Neo4j graph tick, under a TEST-ONLY infrastructure secret, so the
 *     run's keys never collide with live ones (the live ATO_INFRA_HASH_KEY must still be configured, as boot requires;
 *     the suite proves the two key ids differ and never prints or derives anything from the live key but its id);
 *   - prevention with the live READ-ONLY policy registry (every ATO policy shadow) and read-only controls.
 * Free: no LLM path is called (no reviewer). The open /status and /overview routes and the admin campaign route are
 * mounted in-process on a runtime holding these components (local admin secret, never the real admin token).
 * Asserts: model scores recorded beside an unchanged score, or a code-only fail-open reason, never a stall; nothing was
 * decided differently because of the model (no model_raise; record mode shadow); the ring clustered into one ACTIVE ACX-
 * campaign through Neo4j and the memory graph finds the same campaigns from the same window; Redis, Neo4j, ato_campaigns,
 * open routes and the WS bus hold no raw infrastructure value (keyed hashes only); policies / containment / controls
 * unchanged (TS-ATO rows compared without metrics.production); cleanup to zero run rows in Postgres (ato_campaigns
 * included) and zero run nodes in Neo4j; the run's Redis keys carry a TTL (they expire; nothing waits for it).
 * This file reads ground truth to pick the ring accounts for its assertions: it sits under __tests__/, which the label
 * wall does not scan (tests are not detection code). Detection itself never sees labels.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';
import { SafetyControls, createDbControlsStore } from '../../../agents/core/safety/controls.js';
import { createInferenceClient } from '../../../agents/core/account-security/inference-client.js';
import { INFRA_KEY_RE, createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { getRedisClient, isRedisAvailable, closeRedis } from '../../../shared/common/redis-client.js';
import { getNeo4jDriver, closeNeo4j } from '../../../graph/neo4j-client.js';
import { MemoryCampaignGraph } from '../../../evaluation/shared/memory-campaign-graph.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { ATO_TABLES, PREVENTION_TABLES, CAMPAIGN_TABLES } from '../tables.js';
import { createAtoIngestion } from '../ingestion.js';
import { createAtoPrevention } from '../prevention.js';
import { createAtoSecurityRouter } from '../api.js';
import { loadModelMeta } from '../model/model-meta.js';
import { ModelScorer, tritonBackend } from '../model/model-scorer.js';
import { createCampaignService } from '../campaigns/service.js';
import { resolveInfraSecret } from '../campaigns/hash-key.js';
import { RedisCounterStore } from '../campaigns/redis-counter-store.js';
import { Neo4jCampaignGraph } from '../campaigns/neo4j-graph.js';
import { CampaignStore, CAMPAIGN_TABLE, campaignRunIds } from '../campaigns/store.js';
import { edgesFromEvents, aggregateEdges, detectCampaigns } from '../campaigns/detect.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { ACCOUNT_FIELD, AUTH_TOPIC, CAMPAIGN_ID_RE } from '../constants.js';
import { planRun, ALL_CAMPAIGN_TYPES, RING_CAMPAIGN } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';
import { snapshotSafety, countTables, waitForConsumerReady, stripProductionEvidence } from './helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = parseInt(tag, 16);
const RUN_ID = `SIM-IT4-${tag}`;
const GROUP = `ato-ingestion-it4-${tag}`;
const KAFKA_GROUP = `${GROUP}-${AUTH_TOPIC.replace(/\./g, '-')}`;
const PROBE_TYPE = `ato-it4:probe-${tag}`;
const SELLERS = 16;   // >= 14: the ring needs victims and a bait account after the five default campaigns (A-S2)
const TEST_SECRET = `ato-it4-secret-${randomBytes(16).toString('hex')}`;   // test-only, 47 ASCII chars (15 + 32 hex: >= 32 bytes): keys never collide with live ones
const ADMIN = `it4-admin-${randomBytes(12).toString('hex')}`;   // local secret for the in-process router (never the real admin token)
const REDIS_PREFIX = 'ato:infra:v1';
const ATO_IDS = Object.values(ATO_POLICY_IDS);
const OTHER_POLICIES = 25;   // Task 0 snapshot: 25 non-ATO policies; ATO-4 adds exactly one ATO row (TS-ATO-MODEL)
const OTHER_TABLES = ['sellers', 'ato_events', 'profile_updates', 'risk_events', 'seller_risk_profiles', 'cases', 'payouts', 'safety_labels', 'safety_reviewers'];
const MODEL_REASON_RE = /^[a-z0-9_]{1,40}$/;   // fail-open reasons are codes only
const KEY_ANYWHERE = /\b(?:ip|asn|device|bank|account):[0-9a-f]{24}\b/;   // a full keyed hash (open routes show none; admin views a 12-hex prefix)
const IDS_ON_OPEN_ROUTES = /\bACX-|\bAEV-|\bSES-|\bACT-/;
const LABEL_VOCAB = /CMP-|GT-|takeover|\bring\b|phishing|credential_stuffing|sim_swap|session_hijack|mfa_fatigue|attackType/i;
// the longest window + slack of any seed, in seconds: every counter key expires within it (7 d + 1 h for bank)
const MAX_TTL_SEC = Math.max(...Object.values(CAMPAIGN_CONFIG.seeds).map(s => s.windowMinutes)) * 60 + CAMPAIGN_CONFIG.counters.ttlSlackMinutes * 60;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const num = (n) => (typeof n === 'number' ? n : Number(n?.toNumber?.() ?? n));

let streaming, ing, kafkaConsumer, prevention, campaigns, graph, scorer, registry, plan, before, countsBefore, unsubscribe, labels, tickResult;
let server, base, runtime, rawInfra, runAccountKeys, liveKeyId, ingestMs;
let storedCampaigns = [];
let liveCampaignsBefore = null;
/** Final fix I3: every ato_campaigns row that is not this run's, as id -> JSON (byte comparison: the scoped tick and the
 *  cleanup must never rewrite a live row). */
async function nonRunCampaignRows() {
  const rows = await queryAllWhere(getDbOps(), CAMPAIGN_TABLE, '', [], (c) => !campaignRunIds(c).includes(RUN_ID));
  return Object.fromEntries(rows.map(c => [c.campaignId, JSON.stringify(c)]).sort(([a], [b]) => a.localeCompare(b)));
}
const bus = [];

const readOnlyPolicies = () => { const live = createDbPolicyStore(getDbOps); return { loadAll: live.loadAll, load: live.load, save: async () => { throw new Error('read-only policy store (ATO-4 integration never writes policies)'); } }; };
const readOnlyControls = () => { const live = createDbControlsStore(getDbOps); return { load: live.load, save: async () => { throw new Error('read-only controls store (ATO-4 integration never writes controls)'); } }; };
const runEvents = () => new EventStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD }).listByRun(RUN_ID);
const runCampaigns = () => new CampaignStore({ getDb: getDbOps }).listSpanningRun(RUN_ID);
const call = async (path, { admin = false } = {}) => {
  const res = await fetch(base + path, { headers: admin ? { 'x-safety-admin-token': ADMIN } : {} });
  return { status: res.status, body: await res.json() };
};

/** Raw infrastructure and identity values the run carries (IPs, ASNs, fingerprints, bank tokens, emails, phones): none may
 *  appear in Redis, Neo4j, ato_campaigns, open routes or the bus. */
function rawValues(p) {
  const out = new Set();
  for (const r of p.ipReputation || []) { out.add(r.ip); out.add(r.asn); }
  for (const idt of p.identities) { out.add(idt.email); out.add(idt.phone); out.add(idt.bank?.token); }
  for (const e of p.events) {
    out.add(e.ip);
    out.add(e.deviceFingerprint);
    const after = e.change?.after;
    if (typeof after === 'string') out.add(after);
    else if (after?.token) out.add(after.token);
  }
  // >= 4 chars keeps the short ASNs (AS64500) and drops generic fragments; MFA-method objects never enter (strings only)
  return [...out].filter(s => typeof s === 'string' && s.length >= 4);
}
/** Final fix minor 13: a raw value counts only as a whole token (no letter or digit on either side), so an IP never matches
 *  inside a longer IP (10.0.0.1 in 10.0.0.12), a short ASN never inside a longer number, and no generic substring of a
 *  keyed hash or id produces a false positive. */
const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tokenRe = (v) => new RegExp(`(?<![A-Za-z0-9])${escapeRe(v)}(?![A-Za-z0-9])`);
let rawRes = null;
const rawIn = (json) => {
  rawRes ??= rawInfra.map(v => [v, tokenRe(v)]);
  return rawRes.filter(([, re]) => re.test(json)).map(([v]) => v);
};

/** Every counter key the run's events could have touched (ip / asn / device / bank), whether written or only read. */
function candidateCounterKeys(events, hasher) {
  const keys = new Set();
  for (const e of events) {
    for (const k of [e.ip ? hasher.key('ip', e.ip) : null, e.asn ? hasher.key('asn', e.asn) : null, e.deviceKey ?? null, e.bankKey ?? null]) {
      if (k) keys.add(`${REDIS_PREFIX}:${k.split(':')[0]}:${k}`);
    }
  }
  return [...keys];
}

/** SCAN (never KEYS: O(N) and blocking on the shared Redis) over one pattern; bounded. */
async function scanKeys(redis, pattern, maxRounds = 10000) {
  const out = [];
  let cursor = '0';
  for (let i = 0; i < maxRounds; i++) {
    const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
    out.push(...batch);
    cursor = next;
    if (cursor === '0') return out;
  }
  throw new Error(`SCAN ${pattern} did not finish within ${maxRounds} rounds`);
}

async function neo4jRun(query, params) {
  const session = getNeo4jDriver().session();
  try { return await session.run(query, params); } finally { await session.close(); }
}
const RUN_NODES = 'MATCH (a:AtoAccount) WHERE a.runId = $runId OR $runId IN coalesce(a.runIds, [])';

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('ato-4.integration requires DB_BACKEND=postgres');
  for (const t of [...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES), ...Object.keys(CAMPAIGN_TABLES)]) await db().count(t);   // throws if 022-025 missing
  if (String(process.env.GRAPH_BACKEND ?? '').toLowerCase() !== 'neo4j') throw new Error('ato-4.integration requires GRAPH_BACKEND=neo4j');
  // boot enables campaign detection only with the live key (C-F-S1); its id (non-reversible) proves the test key differs
  const live = resolveInfraSecret(process.env);
  if (!live.secret) throw new Error(`ato-4.integration requires ATO_INFRA_HASH_KEY (>= 32 chars) as boot does: ${live.reason}`);
  liveKeyId = createInfraHasher(live.secret).keyId;
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  liveCampaignsBefore = await nonRunCampaignRows();   // before any run row exists
  registry = new PolicyRegistry({ store: readOnlyPolicies() });
  await registry.init();
  for (const id of ATO_IDS) if (registry.get(id)?.mode !== 'shadow') throw new Error(`${id} must exist in shadow: boot the gateway once on this branch (it registers ATO_PACK incl. TS-ATO-MODEL), then stop it`);
  const controls = new SafetyControls({ store: readOnlyControls() });
  await controls.init();

  if (!getRedisClient()) throw new Error('ato-4.integration requires Redis (CACHE_BACKEND=redis, REDIS_URL)');
  for (let i = 0; i < 50 && !isRedisAvailable(); i++) await sleep(100);
  if (!isRedisAvailable()) throw new Error('ato-4.integration requires Redis reachable (CACHE_BACKEND=redis, REDIS_URL)');
  graph = new Neo4jCampaignGraph({ getDriver: getNeo4jDriver, timeoutMs: CAMPAIGN_CONFIG.graph.timeoutMs });
  if (!(await graph.ready())) throw new Error('ato-4.integration requires Neo4j (NEO4J_URL / NEO4J_USER / NEO4J_PASSWORD)');
  const meta = loadModelMeta();
  const timeoutMs = Math.min(200, Math.max(5, Number(process.env.ATO_MODEL_TIMEOUT_MS) || 25));   // boot.js attachModel formula
  if (!process.env.TRITON_URL) throw new Error('ato-4.integration requires TRITON_URL (Triton on host port 8010)');
  const client = createInferenceClient({ baseUrl: process.env.TRITON_URL, model: meta.modelName, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs });
  if (!(await client.ready())) throw new Error('ato-4.integration requires Triton serving ato-risk-v1 (restart Triton after the model commit; TRITON_URL)');
  scorer = new ModelScorer({ meta, backend: tritonBackend(client), timeoutMs });

  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('ato-4.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });
  getEventBus().publish(PROBE_TYPE, { probe: tag });   // proves the subscription sees events (the leak check is not vacuous)
  // scopeRunId: the job reads only this run's events, so no other run's accounts are written to Neo4j or ato_campaigns
  campaigns = createCampaignService({ getDb: getDbOps, secret: TEST_SECRET, counterStore: new RedisCounterStore({ getRedis: getRedisClient, isAvailable: isRedisAvailable, prefix: REDIS_PREFIX }), graph, withStore: true, scopeRunId: RUN_ID, log: (m) => console.warn(m) });
  if (campaigns.hasher.keyId === liveKeyId) throw new Error('test infrastructure key id equals the live one (impossible unless the secrets match)');
  ing = createAtoIngestion({ getDb: getDbOps, groupId: GROUP, log: (m) => console.warn(m) });
  prevention = createAtoPrevention({ getDb: getDbOps, getRegistry: () => registry, getAudit: () => null, getControls: () => controls, log: (m) => console.warn(m) });
  ing.setModel(scorer);
  ing.setCampaigns(campaigns);   // no campaigns.start(): no timer; the suite runs exactly one tick below
  ing.setPrevention(prevention);
  await ing.start({ streaming });
  await waitForConsumerReady(ing, KAFKA_GROUP);
  kafkaConsumer = ing.group._kafkaConsumer;   // kept for afterAll: stop() releases the group handle

  const sellers = await selectSellers({ getDb: getDbOps, count: SELLERS, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, sellers, anchorMs: Math.floor(Date.now() / 60000) * 60000, minutes: 60, historyDays: 6, campaigns: ALL_CAMPAIGN_TYPES });
  rawInfra = rawValues(plan);
  runAccountKeys = new Set(plan.identities.map(i => campaigns.hasher.key('account', i.sellerId)));
  const t0 = Date.now();
  await writeRun({ plan, getDb: getDbOps, produce: (t, k, v) => streaming.produce(t, k, v) });
  const deadline = Date.now() + 300000;   // a stalled model step would show here (fail-open bounds every call)
  while (Date.now() < deadline && (await runEvents()).length < plan.events.length) await sleep(2000);
  ingestMs = Date.now() - t0;
  const settle = Date.now() + 60000;   // prevention runs after the commit marker on per-seller queues
  while (Date.now() < settle && prevention.queues.size > 0) await sleep(500);
  await sleep(2000);
  tickResult = await campaigns.tick();
  storedCampaigns = await runCampaigns();
  labels = await new GroundTruthStore({ getDb: getDbOps }).listByRun(RUN_ID);

  const gate = requireSafetyAdminRead({ getToken: () => ADMIN });
  runtime = {
    ingestion: ing, ingestionStatus: { enabled: true, reason: null }, prevention, preventionStatus: { enabled: true, reason: null },
    model: scorer, modelStatus: { enabled: true, reason: null },
    campaigns, campaignsStatus: { enabled: true, reason: null, keyId: campaigns.hasher.keyId }
  };
  const app = express();
  app.use(express.json());
  app.use('/sec', createAtoSecurityRouter({ getDb: getDbOps, getRuntime: () => runtime, getRegistry: () => registry, adminRead: gate }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
}, 600000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[ato-4 cleanup] ${what} failed:`, String(err?.code || err?.message || err).slice(0, 120));
  try { unsubscribe?.(); } catch (e) { warn('unsubscribe')(e); }
  try { server?.close(); } catch (e) { warn('server')(e); }
  try { await ing?.stop(); } catch (e) { warn('ingestion stop')(e); }
  try { await prevention?.stop({ timeoutMs: 5000 }); } catch (e) { warn('prevention stop')(e); }
  try { await campaigns?.stop({ timeoutMs: 5000 }); } catch (e) { warn('campaigns stop')(e); }
  try {
    if (kafkaConsumer) await kafkaConsumer.disconnect();
    if (streaming?.admin?.deleteGroups) await streaming.admin.deleteGroups([KAFKA_GROUP]);
  } catch (e) { warn('kafka consumer group')(e); }
  try {   // safety net: the last test cleans up and asserts; this only acts if it did not
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    const nodes = graph ? num((await neo4jRun(`${RUN_NODES} RETURN count(a) AS n`, { runId: RUN_ID })).records[0]?.get('n')) : 0;
    if (Object.values(left).some(n => n > 0) || nodes > 0) {
      const r = await cleanupRun({ getDb: getDbOps, runId: RUN_ID, graph });
      console.warn(`[ato-4 cleanup] safety-net cleanup of ${RUN_ID}: ${JSON.stringify({ ato_campaigns: r.ato_campaigns, neo4j: r.neo4j })}`);
    }
  } catch (e) { warn('run cleanup')(e); }
  try { await closeNeo4j(); } catch (e) { warn('neo4j close')(e); }
  try { await closeRedis(); } catch (e) { warn('redis close')(e); }
}, 120000);

describe('ATO-4 on the production stack (Triton model step, Redis counters, Neo4j graph; every ATO policy shadow)', () => {
  it('the plan holds the ring (>= 14 sellers); every event was ingested without a stall', async () => {
    expect(plan.identities).toHaveLength(SELLERS);
    expect(plan.skipped.filter(s => s.type === RING_CAMPAIGN)).toEqual([]);
    const ring = labels.filter(l => l.attackType === RING_CAMPAIGN);
    expect(ring.length).toBeGreaterThanOrEqual(2);
    const events = await runEvents();
    console.log(`[ato-4] ${RUN_ID}: ${events.length}/${plan.events.length} events in ${ingestMs} ms; skipped ${JSON.stringify(plan.skipped)}; ingestion ${JSON.stringify(ing.status())}`);
    expect(events.length).toBe(plan.events.length);
    expect(new Set(events.map(e => e.eventId)).size).toBe(plan.events.length);
    expect(ing.status()).toMatchObject({ failed: 0, preventionFailed: 0 });
    expect(prevention.queues.size).toBe(0);
  });

  it('model: scored events carry a model score (or a code-only fail-open reason) beside an unchanged score', async () => {
    const events = await runEvents();
    const scored = events.filter(e => e.score);
    expect(scored.length).toBeGreaterThan(100);
    const ok = scored.filter(e => e.model?.status === 'ok');
    const unavailable = scored.filter(e => e.model?.status === 'unavailable');
    const reasons = unavailable.reduce((m, e) => ({ ...m, [e.model.reason]: (m[e.model.reason] || 0) + 1 }), {});
    console.log(`[ato-4] model ok ${ok.length}/${scored.length}; unavailable ${JSON.stringify(reasons)}; scorer ${JSON.stringify(scorer.status())}`);
    expect(ok.length + unavailable.length).toBe(scored.length);   // every scored event has a model record
    expect(ok.length > 0 || (unavailable.length === scored.length && unavailable.every(e => MODEL_REASON_RE.test(e.model.reason)))).toBe(true);
    for (const e of ok) {
      expect(e.model).toMatchObject({ version: 'ato-risk-v1', status: 'ok', reason: null });
      expect(e.model.value).toBeGreaterThanOrEqual(0);
      expect(e.model.value).toBeLessThanOrEqual(100);
      expect(['low', 'grey', 'high']).toContain(e.model.band);
    }
    for (const e of unavailable) { expect(e.model.value).toBeNull(); expect(e.model.reason).toMatch(MODEL_REASON_RE); }
    for (const e of scored) { expect(e.score.signal).toBeUndefined(); expect(e.score.raw).toBeUndefined(); }   // stored score unchanged (no raw / signal)
    for (const e of events.filter(x => !x.score)) expect(e.model).toBeUndefined();
    const st = ing.status();
    expect(st.modelScored).toBeGreaterThanOrEqual(ok.length);   // counted per attempt: a retried ingest scores again (B-m1)
    expect(st.modelUnavailable + st.modelScored).toBeGreaterThanOrEqual(scored.length);
    const s = scorer.status();
    expect(s.scored + s.unavailable).toBeGreaterThanOrEqual(scored.length);   // a retried ingest scores again (B-m1)
  });

  it('events carry keyed infrastructure keys only (no fingerprint, no raw device value)', async () => {
    const events = await runEvents();
    const withDevice = events.filter(e => e.deviceKey);
    expect(withDevice.length).toBeGreaterThan(0);
    expect(withDevice.every(e => INFRA_KEY_RE.test(e.deviceKey) && e.deviceKey.startsWith('device:'))).toBe(true);
    const withBank = events.filter(e => e.bankKey);
    expect(withBank.length).toBeGreaterThan(0);
    expect(withBank.every(e => INFRA_KEY_RE.test(e.bankKey) && e.bankKey.startsWith('bank:'))).toBe(true);
    const json = JSON.stringify(events);
    expect(json).not.toMatch(/"deviceFingerprint"|"fp:[0-9a-f]{24}"/);
  });

  it('shadow: action records carry the model in shadow mode; no decision used it (no model_raise)', async () => {
    const actions = await queryAllByRun(db(), 'ato_actions', RUN_ID);
    const byPolicy = actions.reduce((m, a) => ({ ...m, [a.policyId]: (m[a.policyId] || 0) + 1 }), {});
    console.log(`[ato-4] ${actions.length} would-have actions ${JSON.stringify(byPolicy)}; with campaign hits ${actions.filter(a => a.campaignHits?.length).length}`);
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) {
      expect(a).toMatchObject({ mode: 'shadow', outcome: 'would_have', runId: RUN_ID, simulated: true, caseId: null, holdId: null, challengeId: null });
      expect(a.reasonCodes).not.toContain('model_raise');
      if (a.model) expect(a.model.mode).toBe('shadow');
      expect(Array.isArray(a.campaignHits)).toBe(true);
      for (const k of a.campaignHits) expect(CAMPAIGN_CONFIG.boost.kinds).toContain(k);   // kinds only, never keys
    }
    const ok = (await runEvents()).some(e => e.model?.status === 'ok');
    if (ok) expect(actions.some(a => a.model?.status === 'ok')).toBe(true);
    expect(actions.some(a => a.campaignHits.length > 0)).toBe(true);   // real-time Redis counters fired (the ring shares infrastructure)
    expect(JSON.stringify(actions)).not.toMatch(KEY_ANYWHERE);
    expect(rawIn(JSON.stringify(actions))).toEqual([]);
  });

  it('the ring is one ACTIVE ACX- campaign found through Neo4j; the memory graph finds the same campaigns', async () => {
    console.log(`[ato-4] tick ${JSON.stringify(tickResult)}; campaigns ${JSON.stringify(campaigns.status())}`);
    expect(tickResult).toEqual({ campaigns: storedCampaigns.length });
    expect(campaigns.status()).toMatchObject({ graph: 'ok', ticks: 1, tickFailed: 0, graphFailed: 0, truncated: false, graphTruncated: false });
    const ring = [...new Set(labels.filter(l => l.attackType === RING_CAMPAIGN).map(l => l.sellerId))].sort();
    expect(ring.length).toBeGreaterThanOrEqual(2);
    const mine = storedCampaigns;
    expect(mine.length).toBeGreaterThanOrEqual(1);
    const hit = mine.find(c => ring.every(s => c.members.includes(s)));
    expect(hit, `one campaign holds every ring account (${mine.length} campaigns)`).toBeTruthy();
    expect(hit.campaignId).toMatch(CAMPAIGN_ID_RE);
    expect(hit.status).toBe('ACTIVE');
    for (const c of mine) {
      expect(c).toMatchObject({ runIds: [RUN_ID], runId: RUN_ID, simulated: true, keyId: campaigns.hasher.keyId, version: CAMPAIGN_CONFIG.version, unresolvedMembers: 0 });
      expect(c.members.every(m => plan.identities.some(i => i.sellerId === m))).toBe(true);
      for (const i of c.infrastructure) expect(i.key).toMatch(INFRA_KEY_RE);
      for (const l of c.links) expect(l.key).toMatch(INFRA_KEY_RE);
    }
    const json = JSON.stringify(mine);
    expect(json).not.toMatch(LABEL_VOCAB);
    expect(json).not.toMatch(/btok_|fp:|@example\.test|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    expect(rawIn(json)).toEqual([]);
    // parity: the tick's exact window (same nowIso, same horizon, same events) through the memory graph
    const nowIso = campaigns.stats.lastTickAt;
    const sinceIso = new Date(Date.parse(nowIso) - CAMPAIGN_CONFIG.graph.horizonMinutes * 60000).toISOString();
    const events = (await runEvents()).filter(e => e.ts >= sinceIso && e.ts <= nowIso);
    const { edges, accountIdOf, runOf } = edgesFromEvents(events, { hasher: campaigns.hasher, accountField: ACCOUNT_FIELD });
    const mem = new MemoryCampaignGraph();
    await mem.upsertEdges(aggregateEdges(edges), { runOf });
    const memFound = detectCampaigns(await mem.sharedInfra({ sinceIso, maxShare: CAMPAIGN_CONFIG.graph.maxShare }), { config: CAMPAIGN_CONFIG, nowIso, accountIdOf, runOf });
    const view = (c) => [c.campaignId, c.members, c.infrastructure.map(i => i.key), c.seedKinds, c.firstSeenAt, c.lastSeenAt];
    const byId = (a, b) => (a[0] < b[0] ? -1 : 1);
    expect(memFound.map(view).sort(byId)).toEqual(mine.map(view).sort(byId));
  });

  it('Redis holds keyed hashes only; the run\'s counter keys carry a TTL within the longest window + slack', async () => {
    const redis = getRedisClient();
    const all = await scanKeys(redis, `${REDIS_PREFIX}:*`);
    expect(all.length).toBeGreaterThan(0);
    for (const k of all) expect(k.slice(REDIS_PREFIX.length + 1).split(':').slice(-2).join(':')).toMatch(INFRA_KEY_RE);   // live keys too: format only
    const mine = [];
    for (const k of candidateCounterKeys(await runEvents(), campaigns.hasher)) if (await redis.exists(k)) mine.push(k);
    const kinds = new Set(mine.map(k => k.split(':')[3]));
    console.log(`[ato-4] redis: ${all.length} ATO counter keys, ${mine.length} of this run (kinds ${[...kinds].sort().join(',')})`);
    expect(mine.length).toBeGreaterThan(0);
    expect(kinds.has('device') || kinds.has('bank')).toBe(true);
    for (const k of mine) {
      const ttl = await redis.ttl(k);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(MAX_TTL_SEC);
      const members = await redis.zrange(k, 0, -1);
      expect(members.length).toBeGreaterThan(0);
      for (const m of members) { expect(m).toMatch(INFRA_KEY_RE); expect(runAccountKeys.has(m)).toBe(true); }   // only this run's accounts (test key)
    }
    expect(rawIn(JSON.stringify(mine))).toEqual([]);
  });

  it('Neo4j holds keyed hashes only: account and infrastructure nodes of the run, whitelisted properties', async () => {
    const res = await neo4jRun(`${RUN_NODES} MATCH (a)-[u:ATO_USED]->(i:AtoInfra) RETURN properties(a) AS a, properties(u) AS u, properties(i) AS i LIMIT 20000`, { runId: RUN_ID });
    console.log(`[ato-4] neo4j: ${res.records.length} ATO_USED edges of the run`);
    expect(res.records.length).toBeGreaterThan(0);
    const props = [];
    for (const r of res.records) {
      const a = r.get('a'); const u = r.get('u'); const i = r.get('i');
      props.push(a, u, i);
      expect(a.key).toMatch(INFRA_KEY_RE);
      expect(runAccountKeys.has(a.key)).toBe(true);
      expect(Object.keys(a).every(k => ['key', 'runId', 'runIds', 'simulated'].includes(k))).toBe(true);
      expect(a.runId).toBe(RUN_ID);
      expect(a.simulated).toBe(true);
      expect([...a.runIds]).toEqual([RUN_ID]);
      expect(i.key).toMatch(INFRA_KEY_RE);
      expect(Object.keys(i).every(k => ['key', 'kind', 'net'].includes(k))).toBe(true);
      expect(i.key.startsWith(`${i.kind}:`)).toBe(true);
      expect(Object.keys(u).every(k => ['edge', 'firstTs', 'lastTs'].includes(k))).toBe(true);
    }
    expect(rawIn(JSON.stringify(props))).toEqual([]);
  });

  it('open /status and /overview: model and campaign components (key id, never the key), counts only', async () => {
    const st = await call('/sec/status');
    const ov = await call('/sec/overview?hours=24');
    expect(st.status).toBe(200);
    expect(ov.status).toBe(200);
    console.log(`[ato-4] /status.model ${JSON.stringify(st.body.data.model)}; /status.campaigns ${JSON.stringify(st.body.data.campaigns)}; /overview.campaigns ${JSON.stringify(ov.body.data.campaigns)}`);
    expect(st.body.data.model).toMatchObject({ enabled: true, version: 'ato-risk-v1', backend: 'triton' });
    expect(st.body.data.campaigns).toMatchObject({ enabled: true, keyId: campaigns.hasher.keyId, graph: 'ok', ticks: 1 });
    expect(st.body.data.campaigns.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(st.body.data.campaigns.keyId).not.toBe(liveKeyId);
    expect(ov.body.data.campaigns).toBeTruthy();
    const runSellerIds = plan.identities.map(i => i.sellerId);
    for (const json of [JSON.stringify(st.body), JSON.stringify(ov.body)]) {
      expect(json).not.toMatch(IDS_ON_OPEN_ROUTES);
      expect(json).not.toMatch(KEY_ANYWHERE);
      expect(json.includes(TEST_SECRET)).toBe(false);
      expect(json.includes(RUN_ID)).toBe(false);
      expect(runSellerIds.filter(id => json.includes(id))).toEqual([]);
      expect(rawIn(json)).toEqual([]);
    }
  });

  it('admin campaign views: members are seller ids, infrastructure a 12-hex key prefix only (never a full key or raw value)', async () => {
    const id = storedCampaigns[0].campaignId;
    expect((await call(`/sec/campaigns/${id}`)).status).toBe(401);   // admin only
    const one = await call(`/sec/campaigns/${id}`, { admin: true });
    const g = await call(`/sec/campaigns/${id}/graph`, { admin: true });
    expect(one.status).toBe(200);
    expect(g.status).toBe(200);
    expect(one.body.data.campaignId).toBe(id);
    for (const i of one.body.data.infrastructure) expect(i.key).toMatch(/^(ip|asn|device|bank|account):[0-9a-f]{12}$/);
    for (const json of [JSON.stringify(one.body), JSON.stringify(g.body)]) {
      expect(json).not.toMatch(KEY_ANYWHERE);
      expect(rawIn(json)).toEqual([]);
    }
  });

  it('nothing reached the WebSocket bus: no event ids, campaign ids, keys, run or seller ids, raw values', () => {
    expect(bus.some(e => e.type === PROBE_TYPE)).toBe(true);
    const runSellerIds = plan.identities.map(i => i.sellerId);
    const leaked = bus.filter((e) => {
      if (e.type === PROBE_TYPE) return false;
      const json = JSON.stringify(e.data ?? null);
      return e.type === 'auth:events' || e.metadata?.topic === AUTH_TOPIC || /\bAEV-|\bSES-|\bACX-|btok_|@example\.test/.test(json) || KEY_ANYWHERE.test(json)
        || json.includes(RUN_ID) || runSellerIds.some(id => json.includes(id)) || rawIn(json).length > 0;
    });
    expect(leaked.map(e => e.type)).toEqual([]);
  });

  it('final fix I3: the run-scoped tick left every non-run ato_campaigns row byte-identical (no stale-close, no supersede)', async () => {
    expect(liveCampaignsBefore).not.toBeNull();
    expect(await nonRunCampaignRows()).toEqual(liveCampaignsBefore);
  });

  it('safety state: 25 non-ATO + 5 ATO rows (TS-ATO-MODEL shadow) unchanged; containment and controls identical; production tables unchanged', async () => {
    const now = await snapshotSafety(db());
    const ids = Object.keys(before.policies);
    expect(ids.filter(id => ATO_IDS.includes(id)).sort()).toEqual([...ATO_IDS].sort());
    expect(ids.filter(id => !ATO_IDS.includes(id))).toHaveLength(OTHER_POLICIES);
    for (const id of ATO_IDS) expect(JSON.parse(now.policies[id]).mode).toBe('shadow');
    expect(stripProductionEvidence(now.policies)).toEqual(stripProductionEvidence(before.policies));
    expect(now.modes).toBe(before.modes);
    expect(now.manifests).toBe(before.manifests);
    expect(now.controls).toBe(before.controls);
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
  });

  it('cleanup by runId: zero run rows in Postgres (ato_campaigns included) and zero run nodes in Neo4j; Redis keys expire by TTL', async () => {
    server.close();
    await ing.stop();   // no in-flight ingestion or tick may re-add rows or nodes while the run is deleted
    await prevention.stop({ timeoutMs: 5000 });
    await campaigns.stop({ timeoutMs: 5000 });
    const events = await runEvents();   // read before the events are deleted
    // final fix minor 13: every infrastructure key the run's events produced (not only the stored campaigns' seeds), so
    // orphaned infrastructure nodes of the run are checked exhaustively
    const infraKeys = [...new Set([...storedCampaigns.flatMap(c => c.infrastructure.map(i => i.key)), ...edgesFromEvents(events, { hasher: campaigns.hasher, accountField: ACCOUNT_FIELD }).edges.map(e => e.infra)])];
    expect(infraKeys.length).toBeGreaterThan(storedCampaigns.length);   // not vacuous: event-derived keys are included
    const counterKeys = candidateCounterKeys(events, campaigns.hasher);
    const result = await cleanupRun({ getDb: getDbOps, runId: RUN_ID, graph });
    console.log(`[ato-4] cleanup ${JSON.stringify({ auth_events: result.auth_events, ato_actions: result.ato_actions, ato_campaigns: result.ato_campaigns, neo4j: result.neo4j })}`);
    expect(result).toMatchObject({ auth_events: plan.events.length, seller_identities: SELLERS, ato_ground_truth: plan.labels.length, ato_campaigns: storedCampaigns.length });
    expect(result.ato_campaigns_detached).toBeUndefined();
    expect(result.neo4j).toMatchObject({ error: null });
    expect(result.neo4j.deleted).toBeGreaterThan(0);
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(Object.entries(left).filter(([, n]) => n > 0)).toEqual([]);
    expect(num((await neo4jRun(`${RUN_NODES} RETURN count(a) AS n`, { runId: RUN_ID })).records[0].get('n'))).toBe(0);
    // the run's infrastructure nodes went with it (orphans deleted; the test key shares no node with live data)
    expect(num((await neo4jRun('MATCH (i:AtoInfra) WHERE i.key IN $keys RETURN count(i) AS n', { keys: infraKeys })).records[0].get('n'))).toBe(0);
    // Redis: no delete by design (cleanup leaves the keyed counters to expire); every key of the run still carries its TTL
    const redis = getRedisClient();
    let remaining = 0;
    for (const k of counterKeys) {
      if (!(await redis.exists(k))) continue;
      remaining++;
      const ttl = await redis.ttl(k);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(MAX_TTL_SEC);
    }
    expect(remaining).toBeGreaterThan(0);   // the check is not vacuous (the 24 h device and 7 d bank windows outlive the suite)
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
    expect(await nonRunCampaignRows()).toEqual(liveCampaignsBefore);   // final fix I3: cleanup touched no live campaign row
  });
});
