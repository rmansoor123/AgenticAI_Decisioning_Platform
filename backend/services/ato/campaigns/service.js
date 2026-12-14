// backend/services/ato/campaigns/service.js
/**
 * Campaign detection service (spec §10; plan ATO-4 rulings 13-15, 21). observe(): the real-time counters plus the
 * ACTIVE-campaign index (in memory, refreshed after every tick and at start); hits are infrastructure kinds only.
 * tick() (every graph.intervalMs, no overlap): read the horizon of auth events from Postgres (bounded, truncation
 * flagged), MERGE their keyed edges into the graph (schema ensured on the first tick, never at start, so a down Neo4j
 * cannot hold boot), ask the graph for shared infrastructure (bounded by SHARED_INFRA_LIMIT, a full read is flagged:
 * F-m2), cluster (detect.js), upsert ato_campaigns (each row carries the hash key id, never the key: C-F-S1), close stale
 * ACTIVE campaigns, close ACTIVE campaigns superseded by a re-found one that now holds their naming seed key
 * (closedReason 'superseded', supersededBy the survivor: C-F-S2; never on a truncated tick), refresh the index. An
 * unchanged CLOSED campaign is not rewritten. A run-scoped tick (scopeRunId, integration tests) writes and reconciles only
 * rows whose runIds are all that run: live rows are never touched (final fix I3).
 * Fail-soft everywhere: a graph or store failure is counted with a code and leaves the previous index in place; nothing
 * here throws into ingestion or boot.
 * Known limits: each tick re-MERGEs the whole horizon window (<= maxEvents events, about maxEvents / batch transactions),
 * so Neo4j mirrors the Postgres window (F-m6); a tick racing `ato:simulate --cleanup` can re-MERGE a run's graph nodes
 * after their deleteRun (clean up with the graph job idle, or re-run the cleanup: F-m7). The in-memory ACTIVE-campaign
 * index is rebuilt only by refreshIndex (start and the end of every tick): after `ato:simulate --cleanup` (a separate
 * process) deletes or detaches campaigns, their infrastructure keys can keep boosting in a running gateway for up to one
 * graph interval (5 min) until the next tick (final fix minor 7: documented window; in shadow it changes would-have
 * records only).
 */
import { EventStore } from '../../../agents/core/account-security/events.js';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { InfraCounters } from '../../../agents/core/account-security/infra-counters.js';
import { ACCOUNT_FIELD, errorCode } from '../constants.js';
import { CAMPAIGN_CONFIG } from './config.js';
import { CampaignStore, campaignRunIds } from './store.js';
import { edgesFromEvents, aggregateEdges, detectCampaigns, campaignIdFor } from './detect.js';

export { CAMPAIGN_CONFIG };
const EPOCH = '1970-01-01T00:00:00.000Z';
/** The most shared-infrastructure rows one tick reads from the graph; a read that returns this many is flagged. */
export const SHARED_INFRA_LIMIT = 5000;

/** The re-found ACTIVE campaign that holds `c`'s naming seed key (the key whose campaignIdFor is c's id), or null: a
 *  campaign is superseded only when its own seed now belongs to another campaign (merged into an older one), never
 *  merely because members overlap (its seed may have lapsed: it then closes as stale). Review fix 3. */
function survivorOf(c, found) {
  return found.find(f => f.infrastructure.some(i => campaignIdFor(i.key) === c.campaignId)) ?? null;
}
/** Final fix I3: a row belongs to run `runId` when every run it spans is that run (a live row has runIds []). */
const ofRun = (row, runId) => { const ids = campaignRunIds(row); return ids.length > 0 && ids.every(r => r === runId); };
const SAME_FIELDS = ['members', 'infrastructure', 'links', 'seedKinds', 'firstSeenAt', 'lastSeenAt', 'unresolvedMembers', 'runIds', 'simulated', 'version', 'keyId'];
const sameRow = (a, b) => SAME_FIELDS.every(f => JSON.stringify(a?.[f] ?? null) === JSON.stringify(b?.[f] ?? null));

export class CampaignService {
  constructor({ getDb, counters, hasher, graph = null, store = null, config = CAMPAIGN_CONFIG, clock = Date.now, log = (m) => console.warn(m), accountField = ACCOUNT_FIELD, scopeRunId = null }) {
    Object.assign(this, { getDb, counters, hasher, graph, store, config, clock, log, accountField, scopeRunId });
    this.index = new Map();
    this.ticking = null;
    this.timer = null;
    this.first = null;
    this.schemaReady = false;
    this.graphStatus = graph ? 'not_run' : 'off';
    this.stats = { ticks: 0, tickFailed: 0, graphFailed: 0, lastTickAt: null, lastTickMs: null, lastFailureCode: null, active: 0, edgesLastTick: 0, campaignsFound: 0, superseded: 0, truncated: false, graphTruncated: false, graphTruncatedTicks: 0, indexHits: 0 };
  }

  async observe(event) {
    const c = await this.counters.observe(event);
    const keys = { ip: event.ip ? this.hasher.key('ip', event.ip) : null, device: event.deviceKey ?? null, bank: event.bankKey ?? null };
    const fromIndex = this.config.boost.kinds.filter(k => keys[k] && this.index.has(keys[k]));
    if (fromIndex.length) this.stats.indexHits++;
    return { hits: [...new Set([...c.hits, ...fromIndex])].sort(), status: c.status, reason: c.reason };
  }

  async refreshIndex(nowMs = this.clock()) {
    if (!this.store) return;
    const g = this.config.graph;
    const active = await this.store.listActiveSince(new Date(nowMs - g.activeMinutes * 60000).toISOString());
    const next = new Map();
    for (const c of active) for (const i of c.infrastructure) if (this.config.boost.kinds.includes(i.kind)) next.set(i.key, c.campaignId);
    this.index = next;
    this.stats.active = active.length;
  }

  tick() {
    if (this.ticking) return this.ticking;
    this.ticking = this._tick().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  /** Graph step: schema once, MERGE the window, read shared infrastructure. null when the graph failed (counted). */
  async _graphRows(edges, runOf, sinceIso) {
    const g = this.config.graph;
    try {
      if (!this.schemaReady && typeof this.graph.ensureSchema === 'function') { await this.graph.ensureSchema(); this.schemaReady = true; }
      await this.graph.upsertEdges(aggregateEdges(edges), { runOf, batch: g.batch });
      const rows = await this.graph.sharedInfra({ sinceIso, maxShare: g.maxShare, limit: SHARED_INFRA_LIMIT });
      this.stats.graphTruncated = rows.length >= SHARED_INFRA_LIMIT;
      if (this.stats.graphTruncated) this.stats.graphTruncatedTicks++;
      this.graphStatus = 'ok';
      return rows;
    } catch (err) {
      this.graphStatus = 'unavailable';
      this.stats.graphFailed++;
      this.stats.lastFailureCode = errorCode(err);
      this.log(`[ato] campaign graph tick: ${errorCode(err)}`);
      return null;
    }
  }

  async _tick() {
    if (!this.store) return { skipped: 'no_store' };
    const t0 = Date.now();
    const g = this.config.graph;
    const nowMs = this.clock();
    const nowIso = new Date(nowMs).toISOString();
    try {
      const sinceIso = new Date(nowMs - g.horizonMinutes * 60000).toISOString();
      const evStore = new EventStore({ getDb: this.getDb, accountField: this.accountField });
      // scopeRunId (integration tests only): read one run's events exhaustively, so no other run's accounts reach the graph
      const { events, truncated } = this.scopeRunId
        ? { events: (await evStore.listByRun(this.scopeRunId)).filter(e => e.ts >= sinceIso && e.ts <= nowIso), truncated: false }
        : await evStore.listWindow({ sinceIso, untilIso: new Date(nowMs + 1).toISOString(), limit: g.maxEvents });
      const { edges, accountIdOf, runOf } = edgesFromEvents(events, { hasher: this.hasher, accountField: this.accountField });
      const rows = this.graph ? await this._graphRows(edges, runOf, sinceIso) : null;
      this.stats.ticks++;
      Object.assign(this.stats, { lastTickAt: nowIso, lastTickMs: Date.now() - t0, edgesLastTick: edges.length, truncated });
      if (!rows) return { skipped: this.graph ? 'graph_unavailable' : 'graph_off' };
      const found = detectCampaigns(rows, { config: this.config, nowIso, accountIdOf, runOf });
      const activeFrom = nowMs - g.activeMinutes * 60000;
      const keyId = this.hasher?.keyId;
      const survivors = [];
      for (const c of found) {
        const prev = await this.store.get(c.campaignId);
        if (this.scopeRunId && prev && !ofRun(prev, this.scopeRunId)) continue;   // a scoped tick never rewrites a row outside its run
        const active = Date.parse(c.lastSeenAt) >= activeFrom;
        const next = { ...c, status: active ? 'ACTIVE' : 'CLOSED', version: this.config.version, keyId };
        // review fix 4: a CLOSED campaign found again unchanged is not rewritten every tick (keeps its updatedAt and any
        // supersession pointer)
        if (!active && prev?.status === 'CLOSED' && sameRow(prev, next)) continue;
        await this.store.upsert({ ...next, ...(active ? {} : { closedReason: 'stale' }), detectedAt: prev?.detectedAt ?? nowIso, updatedAt: nowIso });
        if (active) survivors.push(c);
      }
      const foundIds = new Set(found.map(c => c.campaignId));
      // review fix 3: a truncated read (events or shared infrastructure) may have missed a campaign's own seed, so it never
      // supersedes; stale closing still runs
      const partial = truncated || this.stats.graphTruncated;
      // final fix I3: a run-scoped tick (integration tests) reconciles only its own run's campaigns: it saw no other events,
      // so it must never stale-close or supersede live (or another run's) rows
      for (const c of await this.store.listActiveSince(EPOCH)) {
        if (foundIds.has(c.campaignId)) continue;
        if (this.scopeRunId && !ofRun(c, this.scopeRunId)) continue;
        if (Date.parse(c.lastSeenAt) < activeFrom) { await this.store.upsert({ ...c, status: 'CLOSED', closedReason: 'stale', updatedAt: nowIso }); continue; }
        if (partial) continue;
        const survivor = survivorOf(c, survivors);
        if (survivor) {
          await this.store.upsert({ ...c, status: 'CLOSED', closedReason: 'superseded', supersededBy: survivor.campaignId, updatedAt: nowIso });
          this.stats.superseded++;
        }
      }
      this.stats.campaignsFound = found.length;
      await this.refreshIndex(nowMs);
      return { campaigns: found.length };
    } catch (err) {
      this.stats.tickFailed++;
      this.stats.lastFailureCode = errorCode(err);
      this.log(`[ato] campaign tick failed: ${errorCode(err)}`);
      return { failed: errorCode(err) };
    }
  }

  /** Never touches the graph (its schema is ensured on the first tick): a down Neo4j cannot hold boot. */
  async start() {
    try { await this.refreshIndex(); } catch (err) { this.log(`[ato] campaign index: ${errorCode(err)}`); }
    if (!this.store || this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.config.graph.intervalMs);
    this.timer.unref?.();
    this.first = setTimeout(() => { void this.tick(); }, 30000);
    this.first.unref?.();
  }

  async stop({ timeoutMs = 2000 } = {}) {
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);
    this.timer = null;
    this.first = null;
    if (this.ticking) await Promise.race([this.ticking, new Promise(r => { const t = setTimeout(r, timeoutMs); t.unref?.(); })]);
  }

  /** graph: 'off' (no graph) | the adapter kind before the first tick ('neo4j' | 'memory') | 'ok' | 'unavailable'.
   *  keyId: the non-reversible id of the infrastructure hash key (never the key). */
  status() {
    const graph = !this.graph ? 'off' : this.graphStatus === 'not_run' ? this.graph.kind : this.graphStatus;
    return { graph, keyId: this.hasher?.keyId ?? null, ...this.stats, ...(this.counters?.status?.() ?? {}) };
  }
}

/** `secret` comes from resolveInfraSecret (ATO_INFRA_HASH_KEY, trimmed >= 32 UTF-8 bytes, the infra-hash.js rule); a short one throws infra_secret_short. */
export function createCampaignService({ getDb, secret, counterStore, graph = null, withStore = true, config = CAMPAIGN_CONFIG, clock = Date.now, log, scopeRunId = null }) {
  const hasher = createInfraHasher(secret);
  const counters = new InfraCounters({ store: counterStore, hasher, config, accountField: ACCOUNT_FIELD });
  return new CampaignService({ getDb, counters, hasher, graph, store: withStore ? new CampaignStore({ getDb }) : null, config, clock, log, scopeRunId });
}
