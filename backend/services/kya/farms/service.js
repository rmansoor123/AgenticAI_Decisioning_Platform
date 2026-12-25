// backend/services/kya/farms/service.js — the job that finds agent farms (plan K3 Task 5): every 5 minutes it reads the behaviour rows of
// the sharing window, joins the issuer's answers from pay_checkouts (read only), lets the core rule decide (detectFarms) and keeps
// kya_campaigns, one reputation event and one risk event per farm, and the index the observer asks. It restricts nobody.
//  * Postgres decides; Neo4j is written afterwards and only shown. The rule links the rows itself, so the graph could only repeat its
//    work, and with it in the way an outage of Neo4j would stop detection.
//  * A run is a world of its own, and so are the live rows: each is read with its own limit and handled apart (ruling S8).
//  * Detection goes operator by operator, with a turn of the event loop in between, because Payments scores on the same loop: one operator
//    gives its newest OPERATOR_ROWS rows at most (ruling S25). One that is cut off is read incompletely, and only that one.
//  * The live rows go first and answer at once; then the runs; the graph is written last, beside the next ticks, one write at a time.
//  * A farm keeps the id it was opened with. The core derives an id from the smallest shared key, which changes when a farm grows or old
//    rows leave the window; a farm that shares a member or a key with a known one of its operator is that one. Two that turn out to be
//    one: the older goes on, the other is `superseded`.
//  * What an operator did is charged once. One farm can become two only because an old row left the window. The second is stored as a farm
//    of its own whose `originId` names the farm it comes from, and its charge is that farm's: the ids of both events are made from the
//    origin's, so they exist already. A new farm has an origin when it shares a member with any farm of its operator and run seen in the
//    last ORIGIN_DAYS, open or closed for whatever reason; `pastMembers` are those a farm no longer lists. Only a farm without a member in
//    common with a known one is a new charge.
//  * A farm whose evidence is older than 24 h when it is first found is stored as `stale` and not charged; it is when it goes on. Only
//    open farms are charged, so an event that could not be written in the 24 h before its farm closed is not written any more.
//  * CLOSED `stale`: no new evidence for 24 h. `evidence_gone`: a complete read no longer shows it. After an incomplete read nothing of the
//    operator is closed, superseded or made smaller.
//  * A new rule version closes nothing by itself: a farm that it does not find stays under its old version until it is stale (24 h at
//    most); one that it finds goes on under the new one. `version` names both configs, the farm rule and the behaviour families.
//  * The reputation event is never taken back or repeated. It loses half its weight every `halfLifeDays` of the reputation config, also
//    when the farm closes as `evidence_gone`: 40 points are 20 after 30 days, 5 after 90.
//  * The index answers from memory: operator, principal and run must all match, and nothing older than 24 h answers, whether or not a
//    tick has closed it. It is rebuilt from the ACTIVE rows at start and twice in every tick (after the live rows and at the end); if they cannot be read it stays as it is. A farm that a cleanup (another process) removed leaves it with the next tick.
// Codes and counts only in status and log.
import { isDeepStrictEqual } from 'util';
import { queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { KEY_FIELD_KINDS, detectFarms } from '../../../agents/core/agent-identity/farm-detect.js';
import { K3_STORE_FIELDS } from '../behaviour/stores.js';
import { isOwnCheckout } from '../behaviour/facts.js';
import { safeErrorCode } from '../constants.js';
import { withTimeout } from '../timeouts.js';

export const TICK_EVERY_MS = 5 * 60000;
export const FIRST_TICK_MS = 30000;
export const READ_LIMIT = 20000;
/** The most rows handled without a turn of the event loop, and so the most of one operator: about 38 ms. */
export const OPERATOR_ROWS = 5000;
/** As far back as the reputation service reads: an older charge no longer counts there. */
export const ORIGIN_DAYS = 365;
export const STALE_MS = 24 * 3600e3;
/** A whole window is read at once: longer than a request may wait. */
const READ_TIMEOUT_MS = 30000;
const CHUNK = 500;
const GRAPH_BATCH = 500;
const ANNOUNCED_MAX = 10000;
const PAST_MAX = 2000;
const DAY_MS = 24 * 3600e3;
const DETECTION = 'farm detection';
const GRAPH = 'farm graph';

const iso = (ms) => new Date(ms).toISOString();
const min = (a, b) => (a < b ? a : b);
const max = (a, b) => (a > b ? a : b);
const union = (a, b) => [...new Set([...a, ...b])].sort();
const runOf = (row) => row.runId ?? null;
const nextTurn = () => new Promise((resolve) => { setImmediate(resolve); });
const indexKey = (runId, principalKey) => `${runId ?? 'live'}|${principalKey}`;
const keysOf = (farm) => [...farm.members, ...farm.infrastructure.map(i => i.key)];
function overlaps(a, b) {
  const keys = new Set(keysOf(a));
  return a.operatorId === b.operatorId && keysOf(b).some(k => keys.has(k));
}
/** A row as it is compared: every field, and the order of an object's keys does not count (JSONB has its own). */
const comparable = (row) => Object.fromEntries(K3_STORE_FIELDS.kya_campaigns.map(f => [f, row[f] ?? null]));
const older = (a, b) => (a.firstSeenAt < b.firstSeenAt || (a.firstSeenAt === b.firstSeenAt && a.campaignId < b.campaignId) ? a : b);

/** Which stored farm each found one is: found -> row. `known`: every stored farm of the operator, of this run. */
function matchKnown(found, known, sinceIso) {
  const match = new Map();
  const taken = new Set();
  const isActive = (c) => c.status === 'ACTIVE';
  const isRecent = (c) => c.closedReason !== 'superseded' && c.lastSeenAt >= sinceIso;
  const same = (f, c) => c.campaignId === f.campaignId;
  // the first rule that fits wins, for all of `found` before the next rule is tried
  for (const fits of [(f, c) => isActive(c) && same(f, c), (f, c) => isActive(c) && overlaps(f, c), (f, c) => isRecent(c) && same(f, c), (f, c) => isRecent(c) && overlaps(f, c), same]) {
    for (const f of found) {
      if (match.has(f)) continue;
      const candidates = known.filter(c => !taken.has(c.campaignId) && fits(f, c));
      if (!candidates.length) continue;
      const row = candidates.reduce(older);
      match.set(f, row); taken.add(row.campaignId);
    }
  }
  return match;
}

/** The id of the farm that a new one comes from, or null. The oldest farm that shares a member with it decides, and that one's own origin
 *  if it has one. A list of members that was cut cannot say who else was in it, so there a shared key is enough. */
function originOf(farm, known, memoryIso) {
  const members = new Set(farm.members);
  const isCut = (c) => c.evidence?.memberCount > c.members.length || (c.pastMembers?.length ?? 0) >= PAST_MAX;
  const related = known.filter(c => c.lastSeenAt >= memoryIso && ([...c.members, ...(c.pastMembers ?? [])].some(m => members.has(m)) || (isCut(c) && overlaps(farm, c))));
  if (!related.length) return null;
  const first = related.reduce(older);
  return first.originId ?? first.campaignId;
}
/** Everyone the farm has listed before, or could not list, and does not list now. */
function pastOf(row, known, members = []) {
  const now = new Set(row.members);
  return union(known?.pastMembers ?? [], [...(known?.members ?? []), ...members]).filter(m => !now.has(m)).slice(0, PAST_MAX);
}

export class FarmService {
  /** `config`: of farmConfigOf. `behaviour`, `campaigns`: the K3 stores; `reputation`: ReputationService; `keyId`: of the hasher that made
   *  the keys. `graph`: Neo4jKyaGraph, or null for `graphReason`. `scopeRunId`: reads, writes and answers for this run only. */
  constructor({ getDb, behaviour, campaigns, reputation, riskEvents, config, keyId, graph = null, graphReason = 'graph_backend_not_neo4j', scopeRunId = null, readLimit = READ_LIMIT, operatorRows = OPERATOR_ROWS, chunk = CHUNK, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getDb, behaviour, campaigns, reputation, riskEvents, config, keyId, graph, graphReason: graph ? null : graphReason, scopeRunId, readLimit, operatorRows, chunk, clock, log });
    this.stats = {
      ticks: 0, lastTickAt: null, found: 0, structureOnly: 0, opened: 0, updated: 0, closed: 0, foundLate: 0, truncated: 0, riskEvents: 0, riskEventsCapped: 0, failed: 0, lastFailureCode: null,
      graphAvailable: false, graphFailed: 0, graphSkipped: 0, graphFailureCode: null
    };
    this.index = new Map();       // operator -> run and principal -> { until, answer }
    this.active = 0;
    this.announced = new Set();   // farms whose two events are known to be written
    this.schemaReady = false;
    this.logged = new Set();
    this.timer = null; this.inflight = null; this.graphing = null; this.loading = null; this.running = false; this.stopping = false;
  }

  /** The active farm this checkout belongs to: { campaignId, status }, or null. Synchronous, from memory; never throws. */
  activeFarmOf({ operatorId, principalKey, runId = null }) {
    const hit = this.index.get(operatorId)?.get(indexKey(runId, principalKey));
    return hit && this.clock() <= hit.until ? hit.answer : null;
  }
  _listActive() { return this.campaigns.listWhere('status', 'ACTIVE', { timeoutMs: READ_TIMEOUT_MS }).then(rows => rows.filter(c => this.scopeRunId === null || runOf(c) === this.scopeRunId)); }
  async refreshIndex() {
    const active = await this._listActive();
    const index = new Map();
    for (const c of active) {
      const entry = Object.freeze({ until: Date.parse(c.lastSeenAt) + STALE_MS, answer: Object.freeze({ campaignId: c.campaignId, status: c.status }) });
      if (!index.has(c.operatorId)) index.set(c.operatorId, new Map());
      const own = index.get(c.operatorId);
      for (const principal of c.members) {
        const key = indexKey(runOf(c), principal);
        if (!(own.get(key)?.until >= entry.until)) own.set(key, entry);   // the one with the latest evidence answers
      }
    }
    this.index = index;
    this.active = active.length;
  }

  /** Finds, keeps and charges the farms and refreshes the index; does not wait for the graph. Never throws: each run and each farm fails
   *  alone, is counted, and is tried again by the next tick. Calls that overlap share one run. */
  decide() {
    this.inflight ??= this._tick().finally(() => { this.inflight = null; });
    return this.inflight;
  }
  /** decide(), and then the end of the graph write, if there is one. */
  async tick() {
    await this.decide();
    await this.graphing;
  }
  async _tick() {
    const nowMs = this.clock();
    const failedBefore = this.stats.failed;
    const t = {
      nowIso: iso(nowMs), staleIso: iso(nowMs - STALE_MS), sinceIso: iso(nowMs - this.config.behaviour.windowMinutes.sharing * 60000), memoryIso: iso(nowMs - ORIGIN_DAYS * DAY_MS),
      found: 0, structureOnly: 0, graphRows: this.graph && !this.graphing ? [] : null
    };
    await this._part(async () => {
      const active = await this._listActive();
      const world = (runId) => this._part(() => this._world(runId, active.filter(c => runOf(c) === runId), t));
      if (this.scopeRunId !== null) await world(this.scopeRunId);
      else {
        await world(null);
        await this._part(() => this.refreshIndex());
        let runs = union(active.map(runOf).filter(Boolean), []);
        await this._part(async () => { runs = union(await this.behaviour.runIdsSince(t.sinceIso, { timeoutMs: READ_TIMEOUT_MS }), runs); });
        for (const runId of runs) await world(runId);
      }
      Object.assign(this.stats, { found: t.found, structureOnly: t.structureOnly });
    });
    await this._part(() => this.refreshIndex());
    this.stats.ticks++;
    this.stats.lastTickAt = t.nowIso;
    if (this.stats.failed === failedBefore) this._forget(DETECTION);
    if (!this.graph) return;
    if (this.graphing) this.stats.graphSkipped++;
    else if (t.graphRows) this.graphing = this._toGraph(t.graphRows).finally(() => { this.graphing = null; });
  }
  async _part(work) {
    if (this.stopping) return false;
    try { await work(); return true; } catch (err) { this.stats.failed++; this.stats.lastFailureCode = this._report(DETECTION, err); return false; }
  }
  /** Logged once per code until that part works again. -> the code */
  _report(what, err) {
    const code = safeErrorCode(err);
    const line = `[kya] ${what} failed: code=${code}`;
    if (!this.logged.has(line)) { this.logged.add(line); try { this.log(line); } catch { /* logging never stops the job */ } }
    return code;
  }
  _forget(what) { for (const line of this.logged) if (line.startsWith(`[kya] ${what} `)) this.logged.delete(line); }

  /** One run, or the live rows (`runId` null), operator by operator. `active`: its farms that are open. */
  async _world(runId, active, t) {
    const read = await this.behaviour.listByRunSince(runId, t.sinceIso, this.readLimit, { timeoutMs: READ_TIMEOUT_MS });
    const { operators, sharedKeys } = await this._byOperator(read.rows, t);
    const found = new Map();
    const incomplete = new Set();
    for (const [operatorId, { rows, cut }] of operators) {
      const answers = await this._answersOf(rows);
      await nextTurn();
      if (this.stopping) return;
      const { farms, structureOnly, codes } = detectFarms({ rows: rows.map(r => ({ ...r, declined: answers.get(r.checkoutId) ?? null })), config: this.config, nowIso: t.nowIso });
      if (cut || codes.length) incomplete.add(operatorId);
      // the core saw one operator only
      found.set(operatorId, farms.map(f => ({ ...f, crossOperatorLinks: f.infrastructure.filter(i => sharedKeys.has(i.key)).length })));
      t.found += farms.length;
      t.structureOnly += structureOnly;
      t.graphRows?.push(rows);
    }
    if (read.truncated || incomplete.size) this.stats.truncated++;
    const known = await this.campaigns.listWhereIn('operatorId', [...found].filter(([, farms]) => farms.length).map(([id]) => id), { timeoutMs: READ_TIMEOUT_MS, chunk: this.chunk });
    const [knownOf, activeOf] = [known.filter(c => runOf(c) === runId), active].map(rows => Map.groupBy(rows, c => c.operatorId));
    for (const operatorId of new Set([...found.keys(), ...activeOf.keys()])) {
      const own = { found: found.get(operatorId) ?? [], known: knownOf.get(operatorId) ?? [], active: activeOf.get(operatorId) ?? [] };
      if (!own.found.length && !own.active.length) continue;
      await this._reconcile(own, !read.truncated && !incomplete.has(operatorId), t);
      await nextTurn();
    }
  }

  /** The rows (newest first) by operator, without those that name no principal (partial: they link nobody). `sharedKeys`: the linking
   *  values that more than one operator used. */
  async _byOperator(rows, t) {
    const fields = Object.keys(KEY_FIELD_KINDS).filter(f => this.config.linkKinds.includes(KEY_FIELD_KINDS[f]));
    const operators = new Map();
    const userOf = new Map();
    const sharedKeys = new Set();
    for (const [i, r] of rows.entries()) {
      if (i % this.operatorRows === 0) await nextTurn();
      if (!r.principalKey) continue;
      if (!operators.has(r.operatorId)) operators.set(r.operatorId, { rows: [], cut: false });
      const own = operators.get(r.operatorId);
      if (own.rows.length < this.operatorRows) own.rows.push(r); else own.cut = true;
      if (r.ts > t.nowIso) continue;
      for (const key of fields.map(f => r[f]).filter(Boolean)) {
        if (!userOf.has(key)) userOf.set(key, r.operatorId); else if (userOf.get(key) !== r.operatorId) sharedKeys.add(key);
      }
    }
    await nextTurn();
    return { operators, sharedKeys };
  }

  /** checkout id -> declined (true or false), for those the issuer has answered. A failed read is thrown: "unknown" would look like
   *  "not declined" and could close a farm. */
  async _answersOf(rows) {
    const answers = new Map();
    for (let i = 0; i < rows.length && !this.stopping; i += this.chunk) {
      const refs = rows.slice(i, i + this.chunk).map(r => r.requestId);
      const checkouts = await withTimeout(queryAllWhere(this.getDb(), 'pay_checkouts', `data->>'agentRequestRef' IN (${refs.map(() => '?').join(', ')})`, refs, isOwnCheckout), READ_TIMEOUT_MS, 'kya_store_timeout');
      for (const c of checkouts) if (typeof c.issuer?.decision === 'string') answers.set(c.checkoutId, c.issuer.decision === 'declined');
    }
    return answers;
  }

  /** One operator in one run. `known`: every farm stored for it; `active`: those open when the tick began. */
  async _reconcile({ found, known: stock, active }, complete, t) {
    const match = matchKnown(found, stock, t.sinceIso);
    const stored = new Map();   // found -> the id it is stored under
    for (const f of found) {
      await this._part(async () => {
        const known = match.get(f) ?? null;
        const row = this._rowOf(f, known, stock, complete, t) ?? known;
        await this._save(row, known);
        stored.set(f, row.campaignId);
        await this._announce(row, t);
      });
    }
    if (!complete) return;
    const matched = new Set([...match.values()].map(c => c.campaignId));
    for (const c of active) {
      if (matched.has(c.campaignId)) continue;
      const successor = found.find(f => overlaps(f, c));
      if (successor && !stored.has(successor)) continue;   // it could not be stored: next tick
      const reason = successor ? 'superseded' : c.lastSeenAt < t.staleIso ? 'stale' : c.version === this._version() ? 'evidence_gone' : null;
      if (reason) await this._part(() => this._save({ ...c, status: 'CLOSED', closedReason: reason, supersededBy: successor ? stored.get(successor) : null }, c));
    }
  }
  _version() { return `${this.config.version}-${this.config.behaviour.version}`; }

  /** The row a found farm should have; null when what is known of it stays. `stock`: the known farms of the operator. */
  _rowOf(f, known, stock, complete, t) {
    const fresh = f.lastSeenAt >= t.staleIso;
    if (!fresh && known && (known.status === 'CLOSED' || !complete)) return null;
    const joined = known && !complete;
    const now = joined ? this._joined(known, f) : f;
    return {
      ...now, pastMembers: pastOf(now, known, joined ? f.members : []), originId: known ? known.originId ?? null : originOf(f, stock, t.memoryIso), campaignId: known?.campaignId ?? f.campaignId, version: this._version(), keyId: known?.keyId ?? this.keyId,
      firstSeenAt: known ? min(known.firstSeenAt, f.firstSeenAt) : f.firstSeenAt, status: fresh ? 'ACTIVE' : 'CLOSED', closedReason: fresh ? null : 'stale', supersededBy: null
    };
  }
  /** After an incomplete read: what was known and what was found. */
  _joined(known, f) {
    const members = union(known.members, f.members);
    const infrastructure = [...new Map([...known.infrastructure, ...f.infrastructure].map(i => [i.key, i])).values()].sort((a, b) => (a.key < b.key ? -1 : 1));
    return {
      ...f, members: members.slice(0, this.config.maxMembers), infrastructure, agentIds: union(known.agentIds, f.agentIds), families: union(known.families, f.families),
      evidence: { memberCount: Math.max(known.evidence.memberCount, f.evidence.memberCount, members.length), families: { ...known.evidence.families, ...f.evidence.families }, features: { ...known.evidence.features, ...f.evidence.features } },
      crossOperatorLinks: Math.max(known.crossOperatorLinks, f.crossOperatorLinks), checkoutCount: Math.max(known.checkoutCount, f.checkoutCount), lastSeenAt: max(known.lastSeenAt, f.lastSeenAt)
    };
  }

  /** Writes only a change. A known row is updated, not inserted: one that a cleanup has deleted meanwhile does not come back. */
  async _save(row, known) {
    if (known && isDeepStrictEqual(comparable(row), comparable(known))) return;
    await (known ? this.campaigns.update(row) : this.campaigns.put(row));
    if (!known && row.status === 'CLOSED') this.stats.foundLate++;
    else if (row.status === 'CLOSED') this.stats.closed++;
    else if (known?.status === 'ACTIVE') this.stats.updated++;
    else this.stats.opened++;
  }

  /** The two events of an open farm, under the id of the farm it comes from. Their ids are made from that id, so this is tried until both
   *  are written and they are never written twice, however many farms have that origin. The reputation service recomputes the
   *  operator's score at its next tick. */
  async _announce(farm, t) {
    const campaignId = farm.originId ?? farm.campaignId;
    if (farm.status !== 'ACTIVE' || this.announced.has(campaignId)) return;
    const { operatorId, lastSeenAt, runId, simulated } = farm;
    const risk = await this.riskEvents.write({ ...farm, campaignId }, t.nowIso);
    if (risk === 'written') this.stats.riskEvents++;
    if (risk === 'capped') this.stats.riskEventsCapped++;
    await this.reputation.record({ operatorId, code: 'rep_farm_active', sourceType: 'campaign', sourceId: campaignId, ts: lastSeenAt, runId, simulated });
    if (risk === 'capped') return;
    if (this.announced.size >= ANNOUNCED_MAX) this.announced.clear();
    this.announced.add(campaignId);
  }

  /** `groups`: the rows of a tick, one list per operator and run. One failure ends it: every further group would wait for the same
   *  timeout. A stop ends it after the group in progress. Never rejects. */
  async _toGraph(groups) {
    try {
      for (const rows of groups) {
        await nextTurn();
        if (this.stopping) return;
        if (!this.schemaReady) { await this.graph.ensureSchema(); this.schemaReady = true; }
        if (this.stopping) return;
        await this.graph.upsert(rows.filter(r => r.agentId && r.keyRef), { batch: GRAPH_BATCH });
        Object.assign(this.stats, { graphAvailable: true, graphFailureCode: null });
      }
      this._forget(GRAPH);
    } catch (err) {
      this.stats.graphFailed++;
      Object.assign(this.stats, { graphAvailable: false, graphFailureCode: this._report(GRAPH, err) });
    }
  }

  start() {
    if (this.running || this.stopping) return;
    this.running = true;
    this.loading = this._part(() => this.refreshIndex());
    this._schedule(FIRST_TICK_MS);
  }
  _schedule(ms) {
    if (!this.running) return;
    this.timer = setTimeout(() => { this.decide().finally(() => this._schedule(TICK_EVERY_MS)); }, ms);
    this.timer.unref?.();
  }
  /** Settles when the tick and the graph write in progress have reached their next step. Never rejects. */
  async stop() {
    this.running = false; this.stopping = true;
    clearTimeout(this.timer);
    await Promise.all([this.inflight, this.loading, this.graphing]);
  }
  /** `active`: open farms; `members`: principals the index knows; `found`, `structureOnly`: of the last tick. */
  status() {
    return { ...this.stats, active: this.active, members: [...this.index.values()].reduce((n, m) => n + m.size, 0), graphEnabled: this.graph !== null, graphReason: this.graphReason };
  }
}
