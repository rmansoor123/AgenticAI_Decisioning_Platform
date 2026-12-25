// backend/services/payments/campaigns/service.js
/**
 * The campaign graph job (plan P4 rulings 13-14). Every tickMs (first tick firstTickMs after start; NEVER at boot) it reads the
 * last readDays of committed pay_checkouts (bounded, readLimit), derives keyed edges, MERGEs them into the graph (schema
 * ensured on the first tick), asks for infrastructure shared by 2..maxShare accounts (bounded, sharedLimit), detects campaigns,
 * upserts them into pay_campaigns and reconciles the ACTIVE rows it did not find again:
 *   - fewer members than graph.minMembers (a run cleanup detached some, A17) -> CLOSED below_min_members (decided from the
 *     stored row alone, so it also runs on a truncated read);
 *   - a truncated read (checkouts or shared infrastructure) never supersedes (the campaign's own seed may have been missed) and
 *     closes as stale only a campaign whose last activity is already older than activeHours;
 *   - a found ACTIVE campaign holding any of its infrastructure -> CLOSED superseded + supersededBy, else CLOSED stale.
 * Then it rebuilds the in-memory ACTIVE index used by the boost (infra keys and member account keys -> campaign id) from the
 * stored ACTIVE rows seen within activeHours. A CLOSED campaign found again unchanged is not rewritten, and a CLOSED row found
 * again CLOSED keeps its reason and supersededBy.
 * A run-scoped service (scopeRunId: the integration test) reads ONLY that run's checkouts and reconciles ONLY campaigns whose
 * runIds are all that run: live, other-run and mixed-run rows are never written, closed or superseded (ATO-4 15a I1 lesson).
 * Fails soft: any error counts a code and rebuilds the index from the stored ACTIVE rows (Postgres only; final review I2), so
 * a campaign whose last activity is older than activeHours stops boosting even while Neo4j is down; if that read fails too,
 * the index is cleared. Logs and status carry codes and counts only.
 * Known limits: each tick re-MERGEs the whole window; after a run cleanup (a separate process) the running index can keep a
 * deleted campaign's keys for up to one tick (record-only while every action policy is shadow).
 */
import { edgesOf, aggregateEdges, detectCampaigns } from '../../../agents/core/payment-risk/campaign-detect.js';
import { infraKindOf } from '../../../agents/core/payment-risk/hashing.js';
import { errorCode } from '../constants.js';
import { CheckoutStore } from '../stores.js';
import { CAMPAIGN_CONFIG } from './config.js';
import { CAMPAIGN_VERSION, runIdsOf } from './store.js';
import { infraKeysOf, storedKeySource } from './keys.js';

const DAY = 86400e3;
const HOUR = 3600e3;
/** A row belongs to run `runId` when every member and checkout carries that run (a live member's null run tag does not count
 *  as the run: runIdsOf alone would call a live + run mixed row the run's; review I1). */
const ofRun = (row, runId) => {
  const tags = [...(row?.members || []), ...(row?.checkouts || [])].map(x => x?.runId ?? null);
  return tags.length > 0 && tags.every(r => r === runId) && runIdsOf(row).every(r => r === runId);
};
const SAME_FIELDS = ['members', 'infrastructure', 'seedKinds', 'checkouts', 'firstSeenAt', 'lastSeenAt', 'simulated', 'version', 'keyId'];
const sameRow = (a, b) => SAME_FIELDS.every(f => JSON.stringify(a?.[f] ?? null) === JSON.stringify(b?.[f] ?? null));

export class CampaignService {
  constructor({ getDb, hasher, graph, store, config = CAMPAIGN_CONFIG, clock = Date.now, log = (m) => console.warn(m), scopeRunId = null }) {
    Object.assign(this, { getDb, hasher, graph, store, config, clock, log, scopeRunId });
    this.checkouts = new CheckoutStore({ getDb });
    this.index = new Map();
    this.timer = null;
    this.first = null;
    this.running = null;
    this.schemaReady = false;
    this.stats = { ticks: 0, tickFailed: 0, lastTickAt: null, lastTickCode: null, campaignsFound: 0, campaignsActive: 0, campaignsClosed: 0, edgesMerged: 0, graphTruncated: 0 };
  }

  /** Synchronous (ingestion asks per checkout): the infrastructure kinds of `keys` that belong to an ACTIVE campaign. */
  hitsFor(keys) {
    const kinds = new Set();
    for (const v of Object.values(keys || {})) if (v && this.index.has(v)) kinds.add(infraKindOf(v));
    return [...kinds].filter(Boolean).sort();
  }

  _rebuild(active, nowMs) {
    const from = new Date(nowMs - this.config.graph.activeHours * HOUR).toISOString();
    const idx = new Map();
    let n = 0;
    for (const c of active) {
      if (c?.status !== 'ACTIVE' || !(String(c.lastSeenAt) >= from)) continue;
      n++;
      for (const i of c.infrastructure || []) idx.set(i.key, c.campaignId);
      for (const m of c.members || []) idx.set(m.key, c.campaignId);
    }
    this.index = idx;
    this.stats.campaignsActive = n;
  }

  /** Rebuilds the index from the stored ACTIVE rows (boot fires it once in the background; every tick ends with it). */
  async refreshIndex(nowMs = this.clock()) { this._rebuild(await this.store.listActive(), nowMs); }

  async _read(nowIso) {
    const sinceIso = new Date(Date.parse(nowIso) - this.config.graph.readDays * DAY).toISOString();
    if (this.scopeRunId) {
      const rows = (await this.checkouts.listByRun(this.scopeRunId)).filter(r => r?.eventId && typeof r.ts === 'string' && r.ts >= sinceIso && r.ts < nowIso);
      return { rows, truncated: false, sinceIso };
    }
    const { checkouts, truncated } = await this.checkouts.listWindow({ sinceIso, untilIso: nowIso, limit: this.config.graph.readLimit });
    return { rows: checkouts.filter(r => r?.eventId), truncated, sinceIso };
  }

  tick(opts = {}) {
    if (this.running) return this.running;
    this.running = this._tick(opts).finally(() => { this.running = null; });
    return this.running;
  }

  async _tick({ nowIso = new Date(this.clock()).toISOString() } = {}) {
    this.stats.ticks++;
    try {
      const g = this.config.graph;
      const nowMs = Date.parse(nowIso);
      const { rows, truncated, sinceIso } = await this._read(nowIso);
      const keyed = rows.map(r => ({ ts: r.ts, checkoutId: r.checkoutId, runId: r.runId ?? null, simulated: r.simulated === true, keys: infraKeysOf(this.hasher, storedKeySource(r)) }));
      const runOfAccount = new Map();
      const checkoutsOfAccount = new Map();
      for (const r of keyed) {
        if (!r.keys.account) continue;
        runOfAccount.set(r.keys.account, { runId: r.runId, simulated: r.simulated });
        const l = checkoutsOfAccount.get(r.keys.account) ?? [];
        if (l.length < 20) l.push({ checkoutId: r.checkoutId, runId: r.runId });
        checkoutsOfAccount.set(r.keys.account, l);
      }
      const aggregated = aggregateEdges(edgesOf(keyed));
      if (!this.schemaReady) { await this.graph.ensureSchema(); this.schemaReady = true; }
      await this.graph.upsertEdges(aggregated, { runOf: runOfAccount, batch: g.batch });
      this.stats.edgesMerged += aggregated.length;
      const shared = await this.graph.sharedInfra({ sinceIso, maxShare: g.maxShare, limit: g.sharedLimit });
      const partial = truncated || shared.length >= g.sharedLimit;
      if (partial) this.stats.graphTruncated++;
      const found = detectCampaigns(shared, { graph: g, nowIso, keyId: this.hasher.keyId, version: CAMPAIGN_VERSION, accountsInWindow: new Set(runOfAccount.keys()), runOfAccount, checkoutsOfAccount });
      let closed = 0;
      for (const c of found) {
        const prev = await this.store.get(c.campaignId);
        if (this.scopeRunId && prev && !ofRun(prev, this.scopeRunId)) continue;   // a scoped tick never rewrites a row outside its run
        let next = { ...c, detectedAt: prev?.detectedAt ?? c.detectedAt };
        if (c.status === 'CLOSED' && prev?.status === 'CLOSED') {
          if (sameRow(prev, c)) continue;   // unchanged: keep its updatedAt and reason
          next = { ...next, closedReason: prev.closedReason, ...(prev.supersededBy ? { supersededBy: prev.supersededBy } : {}) };
        }
        await this.store.upsert(next);
        if (c.status === 'CLOSED' && prev?.status === 'ACTIVE') closed++;
      }
      const foundIds = new Set(found.map(c => c.campaignId));
      const survivors = found.filter(c => c.status === 'ACTIVE');
      const existing = this.scopeRunId
        ? (await this.store.listSpanningRun(this.scopeRunId)).filter(c => c.status === 'ACTIVE' && ofRun(c, this.scopeRunId))
        : await this.store.listActive();
      for (const c of existing) {
        if (foundIds.has(c.campaignId)) continue;
        const close = (extra) => this.store.upsert({ ...c, status: 'CLOSED', ...extra, updatedAt: nowIso });
        if ((c.members || []).length < g.minMembers) { await close({ closedReason: 'below_min_members' }); closed++; continue; }
        if (partial) {   // the seed may have been missed: never supersede; close only what is stale by time alone
          if (Date.parse(c.lastSeenAt) < nowMs - g.activeHours * HOUR) { await close({ closedReason: 'stale' }); closed++; }
          continue;
        }
        const keys = new Set((c.infrastructure || []).map(i => i.key));
        const survivor = survivors.find(f => f.infrastructure.some(i => keys.has(i.key)));
        await close(survivor ? { closedReason: 'superseded', supersededBy: survivor.campaignId } : { closedReason: 'stale' });
        closed++;
      }
      await this.refreshIndex(nowMs);
      Object.assign(this.stats, { lastTickAt: nowIso, lastTickCode: null, campaignsFound: found.length });
      this.stats.campaignsClosed += closed;
      return { status: 'ok', found: found.length, active: survivors.length, truncated: partial };
    } catch (err) {
      const code = errorCode(err);
      this.stats.tickFailed++;
      this.stats.lastTickCode = code;
      this.log(`[payments] campaign tick failed: ${code}`);
      await this._refreshAfterFailure(Date.parse(nowIso));
      return { status: 'failed', code };
    }
  }

  /** Final review I2: a failed tick (Neo4j down, or any other error) must not freeze the boost index. It is rebuilt from the
   *  stored ACTIVE rows (Postgres only), which drops every campaign whose last activity is older than activeHours; if that
   *  read fails too, the index is cleared, so the deterministic band stands. Never throws. */
  async _refreshAfterFailure(nowMs) {
    try {
      await this.refreshIndex(Number.isFinite(nowMs) ? nowMs : this.clock());
    } catch (err) {
      this.index = new Map();
      this.stats.campaignsActive = 0;
      this.log(`[payments] campaign index cleared after a failed tick: ${errorCode(err)}`);
    }
  }

  /** Never touches the graph: the first tick (which ensures the schema) runs firstTickMs later, so a down Neo4j cannot hold boot. */
  start() {
    if (this.timer || this.first) return;
    this.first = setTimeout(() => {
      this.first = null;
      void this.tick();
      this.timer = setInterval(() => { void this.tick(); }, this.config.graph.tickMs);
      this.timer.unref?.();
    }, this.config.graph.firstTickMs);
    this.first.unref?.();
  }

  async stop({ timeoutMs = 2000 } = {}) {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = null;
    this.timer = null;
    if (this.running) await Promise.race([this.running, new Promise(r => { const t = setTimeout(r, timeoutMs); t.unref?.(); })]);
  }

  status() { return { ...this.stats, indexSize: this.index.size }; }
}
