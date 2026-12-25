// backend/services/kya/farms/service.js — the job that finds agent farms (plan K3 Task 5): every 5 minutes it reads the behaviour rows of
// the sharing window, joins the issuer's answers from pay_checkouts (read only), lets the core rule decide (detectFarms) and keeps
// kya_campaigns, one reputation event and one risk event per farm, and the index the observer asks. It restricts nobody.
//  * Postgres decides; Neo4j is written afterwards and only shown. The rule links the rows itself, so the graph could only repeat its
//    work, and with it in the way an outage of Neo4j would stop detection.
//  * A run is a world of its own, and so are the live rows: each is read with its own limit and handled apart (ruling S8).
//  * Each operator is read on its own, its newest OPERATOR_ROWS rows, OPERATORS_AT_ONCE side by side, so a busy one is read incompletely
//    and nobody else is (rulings S25, S26). They are judged one per turn of the event loop, because Payments scores on the same loop. One
//    that cannot be read keeps its farms as they are.
//  * The live rows go first and answer at once; then the runs; the graph is written last, beside the next ticks, one write at a time.
//  * A tick is bounded: after LIVE_BUDGET_MS no live operator is started, after BUDGET_MS none at all, and owed events get OWED_BUDGET_MS more; reads that are open then end within
//    OPERATOR_TIMEOUT_MS, and what was found is still stored (a write is never timed out). The next tick goes on with the operators that
//    were left out, and the runs take turns, so none waits for good. An operator of a list too long for one tick waits for its turn too.
//  * A farm keeps the id it was opened with. The core derives an id from the smallest shared key, which changes when a farm grows or old
//    rows leave the window; a farm that continues a known one of its operator and run is that one, if that one is open or was seen in the
//    window. Two that turn out to be one: the older goes on, the other is `superseded`.
//  * What an operator did is charged once. A found farm continues known ones (ruling S29) when at least half of its members were in known farms, all
//    of these together, seen in the last ORIGIN_DAYS; or when it holds at least half of the members of one seen in the window; or when it
//    shares anything with one whose list of members is not complete. If it cannot be that farm (a split: another part is), it is stored
//    with an `originId`, the oldest farm it continues, and its charge is that one's: the ids of both events are made from the origin's, so
//    they exist already. Everything else is a new farm and is charged, also on the device of an old one.
//  * Only a farm whose charge is written or due (`charged`) can make another one free. One that was never charged can be continued, and is
//    charged then: every part of it that comes back, in one tick or in several, has the charge id of that farm.
//  * `members` are all of a farm's people, not only the 200 of the config; `pastMembers` are those it no longer has. `membersCut`: somebody
//    who was in it is in neither list; it stays true.
//  * A farm whose evidence is older than 24 h when it is first found is stored as `stale` and not charged; it is when it goes on.
//  * Events that could not be written before the farm closed are owed: `owedUntil`, OWED_MS after the closing, is on its row until they are.
//    So are those of an open farm that is not found any more. They have OWED_BUDGET_MS of their own in every tick.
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
import { FARM_ID_PREFIX, KEY_FIELD_KINDS, detectFarms } from '../../../agents/core/agent-identity/farm-detect.js';
import { letterIdFor } from '../../../agents/core/agent-identity/ids.js';
import { K3_STORE_FIELDS } from '../behaviour/stores.js';
import { isOwnCheckout } from '../behaviour/facts.js';
import { safeErrorCode } from '../constants.js';
import { withTimeout } from '../timeouts.js';

export const TICK_EVERY_MS = 5 * 60000;
export const FIRST_TICK_MS = 30000;
/** The most rows of one operator in one run, and so the most handled without a turn of the event loop. */
export const OPERATOR_ROWS = 5000;
/** The time of a tick. No operator is started after these, counted from its start: the live ones, and all. Shorter than TICK_EVERY_MS. */
export const LIVE_BUDGET_MS = 90000;
export const BUDGET_MS = 180000;
/** For the events that are owed, after that. */
export const OWED_BUDGET_MS = 20000;
/** All reads of one operator together. */
export const OPERATOR_TIMEOUT_MS = 30000;
/** Of the 20 connections that everything shares. */
export const OPERATORS_AT_ONCE = 4;
export const OPERATOR_LIST_MAX = 2000;
/** How long after its closing a farm still gets events that could not be written. */
export const OWED_MS = 7 * 24 * 3600e3;
/** As far back as the reputation service reads: an older charge no longer counts there. */
export const ORIGIN_DAYS = 365;
export const STALE_MS = 24 * 3600e3;
/** For the job's other reads: longer than a request may wait. */
const READ_TIMEOUT_MS = 30000;
const CHUNK = 500;
const GRAPH_BATCH = 500;
const ANNOUNCED_MAX = 10000;
const PAST_MAX = 5000;
/** Linking values remembered during one run, to see who shares them. */
const SHARED_KEYS_MAX = 200000;
const GRAPH_ROWS_MAX = 20000;
const OWED_FAILURES_MAX = 5;
/** Repeating a read of stored farms that failed, in halves: how long, and after how many failures in a row the database counts as away. A
 *  chunk of 500 is down to one operator after ten. */
const RETRY_MS = 30000;
const RETRY_FAILURES_MAX = 12;
/** Farms handled without a turn. */
const FARMS_PER_TURN = 50;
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
/** The farm whose events a farm is charged with. */
const chargeOf = (farm) => farm.originId ?? farm.campaignId;
const inOrderFrom = (from) => (a, b) => (a < from) - (b < from) || (a < b ? -1 : a > b ? 1 : 0);
const keysOf = (farm) => [...farm.members, ...farm.infrastructure.map(i => i.key)];
/** A row as it is compared: every field, and the order of an object's keys does not count (JSONB has its own). */
const comparable = (row) => Object.fromEntries(K3_STORE_FIELDS.kya_campaigns.map(f => [f, row[f] ?? null]));
const older = (a, b) => (a.firstSeenAt < b.firstSeenAt || (a.firstSeenAt === b.firstSeenAt && a.campaignId < b.campaignId) ? a : b);

/** farms -> (other farm -> those of them that share a member or a key with it) */
function relatedIn(farms) {
  const byKey = new Map();
  for (const c of farms) for (const key of keysOf(c)) { if (!byKey.has(key)) byKey.set(key, []); byKey.get(key).push(c); }
  return (farm) => [...new Set(keysOf(farm).flatMap(key => byKey.get(key) ?? []))];
}
/** What `known` farms a found one continues (ruling S29): farm -> those of them, the oldest first, or none. */
function continuedIn(known, t) {
  const byMember = new Map();
  for (const c of known) if (c.lastSeenAt >= t.memoryIso) for (const m of new Set([...c.members, ...(c.pastMembers ?? [])])) { if (!byMember.has(m)) byMember.set(m, []); byMember.get(m).push(c); }
  const isCut = (c) => c.membersCut === true || c.evidence?.memberCount > c.members.length;
  const relatedCut = relatedIn(known.filter(c => c.lastSeenAt >= t.memoryIso && isCut(c)));
  return (farm) => {
    const members = new Set(farm.members);
    const known = farm.members.filter(m => byMember.has(m));
    const from = [...new Set(known.flatMap(m => byMember.get(m)))];
    const hasHalfOf = (c) => c.lastSeenAt >= t.sinceIso && 2 * c.members.filter(m => members.has(m)).length >= c.members.length;
    const continues = 2 * known.length >= farm.members.length ? from : from.filter(c => hasHalfOf(c) || isCut(c));
    return [...new Set([...continues, ...relatedCut(farm)])].sort((a, b) => (older(a, b) === a ? -1 : 1));
  };
}
/** found farm -> the known ones it continues. If it continues charged ones these are all that count: it is one of them, or comes from the
 *  oldest. If it continues only others it is no freer than they are. */
function continuations(found, known, t) {
  const [charged, uncharged] = [known.filter(c => c.charged), known.filter(c => !c.charged)].map(some => continuedIn(some, t));
  return new Map(found.map((f) => { const paid = charged(f); return [f, paid.length ? paid : uncharged(f)]; }));
}

/** The charge ids of found farms that continue farms never charged, and no charged one: found -> id, the id of the oldest of those. Two
 *  found farms that continue the same one get the same id, whichever is stored first and whatever fails. */
function chargeIds(continues) {
  const ids = new Map();
  const byKnown = new Map();
  for (const [f, from] of continues) {
    if (!from.length || from[0].charged) continue;
    const id = from.map(c => byKnown.get(c.campaignId)).find(Boolean) ?? chargeOf(from[0]);
    ids.set(f, id);
    for (const c of from) if (!byKnown.has(c.campaignId)) byKnown.set(c.campaignId, id);
  }
  return ids;
}

/** Which stored farm each found one is: found -> row, one of those it continues that is open or was closed in the window, or that has its id. */
function matchKnown(found, continues, t) {
  const match = new Map();
  const taken = new Set();
  const isOpen = () => (c) => c.status === 'ACTIVE';
  const isRecent = () => (c) => c.closedReason !== 'superseded' && c.lastSeenAt >= t.sinceIso;
  const same = (f) => (c) => c.campaignId === f.campaignId;
  // the first rule that fits wins, for all of `found` before the next rule is tried
  for (const rules of [[isOpen, same], [isOpen], [isRecent, same], [isRecent], [same]]) {
    for (const f of found) {
      if (match.has(f)) continue;
      const row = continues.get(f).find(c => !taken.has(c.campaignId) && rules.every(rule => rule(f)(c)));
      if (row) { match.set(f, row); taken.add(row.campaignId); }
    }
  }
  return match;
}

/** The people of a farm: { pastMembers, membersCut }. `also`: found with it, but not listed. */
function peopleOf(row, known, also = []) {
  const now = new Set(row.members);
  const past = union(known?.pastMembers ?? [], [...(known?.members ?? []), ...also]).filter(m => !now.has(m));
  return { pastMembers: past.slice(0, PAST_MAX), membersCut: known?.membersCut === true || past.length > PAST_MAX || row.evidence.memberCount > row.members.length + also.filter(m => !now.has(m)).length };
}

export class FarmService {
  /** `config`: of farmConfigOf. `behaviour`, `campaigns`: the K3 stores; `reputation`: ReputationService; `keyId`: of the hasher that made
   *  the keys. `graph`: Neo4jKyaGraph, or null for `graphReason`. `scopeRunId`: reads, writes and answers for this run only.
   *  `now`: measures the time a tick takes, unlike `clock`, which a replay sets. */
  constructor({ getDb, behaviour, campaigns, reputation, riskEvents, config, keyId, graph = null, graphReason = 'graph_backend_not_neo4j', scopeRunId = null, operatorRows = OPERATOR_ROWS, operatorsAtOnce = OPERATORS_AT_ONCE, operatorListMax = OPERATOR_LIST_MAX, graphRowsMax = GRAPH_ROWS_MAX, liveBudgetMs = LIVE_BUDGET_MS, budgetMs = BUDGET_MS, chunk = CHUNK, clock = Date.now, now = () => performance.now(), log = (m) => console.warn(m) }) {
    Object.assign(this, { getDb, behaviour, campaigns, reputation, riskEvents, config, keyId, graph, graphReason: graph ? null : graphReason, scopeRunId, operatorRows, operatorsAtOnce, operatorListMax, graphRowsMax, liveBudgetMs, budgetMs, chunk, clock, now, log });
    this.stats = {
      ticks: 0, lastTickAt: null, found: 0, structureOnly: 0, opened: 0, updated: 0, closed: 0, foundLate: 0, truncated: 0, operatorsLeft: 0, operatorListCut: 0, riskEvents: 0, riskEventsCapped: 0, failed: 0, lastFailureCode: null,
      graphAvailable: false, graphFailed: 0, graphSkipped: 0, graphTruncated: 0, graphFailureCode: null
    };
    this.index = new Map();       // operator -> run and principal -> { until, answer }
    this.active = 0;
    this.announced = new Set();   // farms whose two events are known to be written
    this.cursors = new Map();     // run (or 'live') -> the operator its next tick begins with
    this.owedFrom = '';           // the farm the next tick's owed events begin with
    this.runCursor = null;        // the run the next tick begins with
    this.turn = Promise.resolve();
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
    for (const [i, c] of active.entries()) {
      if (i % FARMS_PER_TURN === 0) await nextTurn();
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
      nowIso: iso(nowMs), staleIso: iso(nowMs - STALE_MS), sinceIso: iso(nowMs - this.config.behaviour.windowMinutes.sharing * 60000), memoryIso: iso(nowMs - ORIGIN_DAYS * DAY_MS), owedIso: iso(nowMs + OWED_MS),
      found: 0, structureOnly: 0, left: 0, graphRoom: this.graphRowsMax, graphRows: this.graph && !this.graphing ? [] : null
    };
    const startedAt = this.now();
    const [liveUntil, until] = [startedAt + this.liveBudgetMs, startedAt + this.budgetMs];
    await this._part(async () => {
      const active = await this._listActive();
      const world = (runId, end) => this._part(() => this._world(runId, active.filter(c => runOf(c) === runId), end, t));
      if (this.scopeRunId !== null) await world(this.scopeRunId, until);
      else {
        await world(null, liveUntil);
        await this._part(() => this.refreshIndex());
        let runs = union(active.map(runOf).filter(Boolean), []);
        await this._part(async () => { runs = union(await this.behaviour.runIdsSince(t.sinceIso, { timeoutMs: READ_TIMEOUT_MS }), runs); });
        await this._runs(runs, world, until);
      }
      await this._owed(active, t);
      Object.assign(this.stats, { found: t.found, structureOnly: t.structureOnly, operatorsLeft: t.left });
    });
    await this._part(() => this.refreshIndex());
    this.stats.ticks++;
    this.stats.lastTickAt = t.nowIso;
    if (this.stats.failed === failedBefore) this._forget(DETECTION);
    if (!this.graph) return;
    if (t.graphRoom < 0) this.stats.graphTruncated++;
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

  /** The runs, beginning with the first that the last tick had no time for, so that a big one does not keep the others waiting for good. */
  async _runs(runs, world, until) {
    for (const run of this.cursors.keys()) if (run !== 'live' && !runs.includes(run)) this.cursors.delete(run);
    const from = this.runCursor ?? '';
    const order = [...runs.filter(r => r >= from), ...runs.filter(r => r < from)];
    for (const runId of order) {
      if (this.stopping) return;
      if (this.now() >= until) { this.runCursor = runId; return; }
      await world(runId, until);
    }
    this.runCursor = null;
  }

  /** One run, or the live rows (`runId` null). A few operators are read and judged at a time, none is started after `until`; then all that
   *  were found are kept, one operator after the other. `active`: its farms that are open. */
  async _world(runId, active, until, t) {
    const name = runId ?? 'live';
    const { ids, next, from } = await this._operatorsOf(runId, active, t);
    const w = { runId, found: new Map(), incomplete: new Set(), userOf: new Map(), sharedKeys: new Set(), partial: next !== null };
    let started = 0;
    const worker = async () => {
      while (started < ids.length && !this.stopping && this.now() < until) {
        const operatorId = ids[started++];
        await this._part(() => this._judge(operatorId, w, t));
      }
    };
    await Promise.all(Array.from({ length: this.operatorsAtOnce }, worker));
    if (this.stopping) return;
    const [first] = [ids[started], next].filter(Boolean).sort(inOrderFrom(from));
    if (first) this.cursors.set(name, first); else this.cursors.delete(name);
    t.left += ids.length - started;
    if (started < ids.length || w.found.size < started) w.partial = true;

    const activeOf = Map.groupBy(active, c => c.operatorId);
    // of an operator that could not be read, or was left out, nothing changes
    const [withFarms, others] = [true, false].map(some => [...w.found.keys()].filter(id => (w.found.get(id).length > 0) === some));
    for (let i = 0; i < withFarms.length; i += this.chunk) await this._part(() => this._keep(withFarms.slice(i, i + this.chunk), activeOf, w, t));
    await this._part(() => this._keep(others.filter(id => activeOf.has(id)), activeOf, w, t));
  }
  /** Stores what was found of some operators. If their stored farms cannot be read, it is tried with each half of them, so that in the end only
   *  the operators it fails for wait for the next tick. `retry` is shared by all parts of a chunk. */
  async _keep(operatorIds, activeOf, w, t, retry = { until: Infinity, failures: 0 }) {
    const asked = operatorIds.filter(id => w.found.get(id).length);
    let rows;
    try {
      rows = await this.campaigns.listWhereIn('operatorId', asked, { timeoutMs: Math.max(1, Math.ceil(Math.min(READ_TIMEOUT_MS, retry.until - this.now()))), chunk: this.chunk });
      retry.failures = 0;
    } catch (err) {
      retry.failures++;
      retry.until = Math.min(retry.until, this.now() + RETRY_MS);
      const half = Math.ceil(operatorIds.length / 2);
      for (const some of [operatorIds.slice(0, half), operatorIds.slice(half)]) {
        if (operatorIds.length === 1 || retry.failures >= RETRY_FAILURES_MAX || this.now() >= retry.until) throw err;
        await this._part(() => this._keep(some, activeOf, w, t, retry));
      }
      return;
    }
    const knownOf = Map.groupBy(rows.filter(c => runOf(c) === w.runId), c => c.operatorId);
    for (const id of operatorIds) {
      // the core saw one operator only
      const found = w.found.get(id).map(f => ({ ...f, crossOperatorLinks: f.infrastructure.filter(i => w.sharedKeys.has(i.key)).length }));
      await nextTurn();
      await this._reconcile({ found, known: knownOf.get(id) ?? [], active: activeOf.get(id) ?? [], partial: w.partial }, !w.incomplete.has(id), t);
    }
  }

  /** Who has rows in the window or an open farm, in the order of their ids from where the last tick stopped. `next`: the first one that a
   *  cut list left out, or null. */
  async _operatorsOf(runId, active, t) {
    const from = this.cursors.get(runId ?? 'live') ?? '';
    const page = (start) => this.behaviour.operatorIdsSince(runId, t.sinceIso, { from: start, max: this.operatorListMax, timeoutMs: READ_TIMEOUT_MS });
    let { ids, next } = await page(from);
    if (from && next === null) {
      const rest = await page('');
      ids = [...ids, ...rest.ids];
      next = rest.next !== null && rest.next < from ? rest.next : null;
    }
    if (next !== null) this.stats.operatorListCut++;
    return { ids: union(ids, active.map(c => c.operatorId)).sort(inOrderFrom(from)), next, from };
  }

  /** Reads one operator's newest rows and lets the core decide on them. */
  async _judge(operatorId, w, t) {
    const until = this.now() + OPERATOR_TIMEOUT_MS;
    const read = await this.behaviour.listByOperatorInRun(operatorId, w.runId, t.sinceIso, this.operatorRows, { timeoutMs: OPERATOR_TIMEOUT_MS });
    const rows = await this._inTurn(() => read.rows.filter(r => r.principalKey));   // one without a principal (partial) can link nobody
    const answers = await this._answersOf(rows, until);
    const judged = await this._inTurn(() => { this._remember(operatorId, rows, w, t); return rows.map(r => ({ ...r, declined: answers.get(r.checkoutId) ?? null })); });
    if (this.stopping) return;
    const { farms, structureOnly, codes } = await this._inTurn(() => detectFarms({ rows: judged, config: this.config, nowIso: t.nowIso }));
    if (read.truncated || codes.length) { w.incomplete.add(operatorId); this.stats.truncated++; }
    w.found.set(operatorId, farms);
    t.found += farms.length;
    t.structureOnly += structureOnly;
    if (t.graphRows && t.graphRoom >= 0) { t.graphRoom -= rows.length; if (t.graphRoom >= 0) t.graphRows.push(rows); }
  }
  /** Runs `work` in a turn of the event loop of its own: operators that are read side by side are still judged one per turn. */
  _inTurn(work) {
    const done = this.turn.then(nextTurn).then(work);
    this.turn = done.then(() => {}, () => {});
    return done;
  }
  /** `sharedKeys`: the linking values that more than one operator used. */
  _remember(operatorId, rows, w, t) {
    const fields = Object.keys(KEY_FIELD_KINDS).filter(f => this.config.linkKinds.includes(KEY_FIELD_KINDS[f]));
    for (const r of rows) {
      if (r.ts > t.nowIso) continue;
      for (const key of fields.map(f => r[f]).filter(Boolean)) {
        const user = w.userOf.get(key);
        if (user !== undefined) { if (user !== operatorId) w.sharedKeys.add(key); } else if (w.userOf.size < SHARED_KEYS_MAX) w.userOf.set(key, operatorId); else w.partial = true;
      }
    }
  }

  /** checkout id -> declined (true or false), for those the issuer has answered. A failed read is thrown: "unknown" would look like
   *  "not declined" and could close a farm. */
  async _answersOf(rows, until) {
    const answers = new Map();
    for (let i = 0; i < rows.length && !this.stopping; i += this.chunk) {
      const refs = rows.slice(i, i + this.chunk).map(r => r.requestId);
      const checkouts = await withTimeout(queryAllWhere(this.getDb(), 'pay_checkouts', `data->>'agentRequestRef' IN (${refs.map(() => '?').join(', ')})`, refs, isOwnCheckout), Math.max(1, Math.ceil(until - this.now())), 'kya_store_timeout');
      for (const c of checkouts) if (typeof c.issuer?.decision === 'string') answers.set(c.checkoutId, c.issuer.decision === 'declined');
    }
    return answers;
  }

  /** One operator in one run. `known`: every farm stored for it; `active`: those open when the tick began. */
  async _reconcile({ found, known: stock, active, partial }, complete, t) {
    const continues = continuations(found, stock, t);
    const match = matchKnown(found, continues, t);
    const chargedAs = chargeIds(continues);
    const ids = new Set(stock.map(c => c.campaignId));
    const stored = new Map();   // found -> the id it is stored under
    for (const [i, f] of found.entries()) {
      if (i % FARMS_PER_TURN === 0) await nextTurn();
      await this._part(async () => {
        const known = match.get(f) ?? null;
        const row = this._rowOf(f, known, { from: continues.get(f), chargeId: chargedAs.get(f) ?? null, ids, partial, complete }, t) ?? known;
        await this._save(row, known);
        stored.set(f, row.campaignId);
        await this._announce(row, t);
      });
    }
    if (!complete) return;
    const matched = new Set([...match.values()].map(c => c.campaignId));
    const successorsOf = relatedIn(found);
    for (const [i, c] of active.entries()) {
      if (i % FARMS_PER_TURN === 0) await nextTurn();
      if (matched.has(c.campaignId)) continue;
      const [successor] = successorsOf(c);
      if (successor && !stored.has(successor)) continue;   // it could not be stored: next tick
      const reason = successor ? 'superseded' : c.lastSeenAt < t.staleIso ? 'stale' : c.version === this._version() ? 'evidence_gone' : null;
      if (reason) await this._part(() => this._save(this._closed({ ...c, closedReason: reason, supersededBy: successor ? stored.get(successor) : null }, t), c));
    }
  }
  _version() { return `${this.config.version}-${this.config.behaviour.version}`; }
  /** The rule a farm is found by now, for the page that shows a farm's evidence beside its thresholds (plan K3 Task 8a). */
  rule() { return { version: this._version(), minPrincipals: this.config.minPrincipals, families: this.config.behaviour.families }; }

  /** An open farm that closes now. Unless its two events are known to be written, they are owed. */
  _closed(row, t) { return { ...row, status: 'CLOSED', owedUntil: this.announced.has(chargeOf(row)) ? null : t.owedIso }; }

  /** The row a found farm should have; null when what is known of it stays. `from`: the farms it continues; `chargeId`:
   *  of chargeIds; `ids`: of the operator's stored farms. */
  _rowOf(f, known, { from, chargeId, ids, partial, complete }, t) {
    const fresh = f.lastSeenAt >= t.staleIso;
    if (!fresh && known && (known.status === 'CLOSED' || !complete)) return null;
    const joined = known && !complete;
    const now = joined ? this._joined(known, f) : f;
    // the same smallest key as a known farm, but other people: a farm of its own needs an id of its own
    const newId = () => (ids.has(f.campaignId) ? letterIdFor(FARM_ID_PREFIX, `farm-again:${JSON.stringify([f.campaignId, f.firstSeenAt, f.members[0]])}`) : f.campaignId);
    const origin = known ?? from[0];   // the oldest
    const campaignId = known?.campaignId ?? newId();
    const originId = chargeId ?? (known ? known.originId ?? null : origin ? chargeOf(origin) : null);
    const row = {
      ...now, ...peopleOf(now, known, joined ? [...known.members, ...f.members] : []), owedUntil: null,
      originId: originId === campaignId ? null : originId, charged: fresh || origin?.charged === true,
      crossOperatorLinks: partial && known ? Math.max(known.crossOperatorLinks ?? 0, now.crossOperatorLinks) : now.crossOperatorLinks,   // not every operator was looked at
      campaignId, version: this._version(), keyId: known?.keyId ?? this.keyId,
      firstSeenAt: known ? min(known.firstSeenAt, f.firstSeenAt) : f.firstSeenAt, status: fresh ? 'ACTIVE' : 'CLOSED', closedReason: fresh ? null : 'stale', supersededBy: null
    };
    return !fresh && known ? this._closed(row, t) : row;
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

  /** The two events of an open farm. The reputation service recomputes the operator's score at its next tick. */
  async _announce(farm, t) { if (farm.status === 'ACTIVE') await this._charge(farm, t); }
  /** Writes both events under the id of the farm this one comes from. Their ids are made from that id, so this is tried until both are written
   *  and they are never written twice, however many farms have that origin. -> whether both are written. */
  async _charge(farm, t) {
    const campaignId = chargeOf(farm);
    if (this.announced.has(campaignId)) return true;
    const { operatorId, lastSeenAt, runId, simulated } = farm;
    const risk = await this.riskEvents.write({ ...farm, campaignId }, t.nowIso);
    if (risk === 'written') this.stats.riskEvents++;
    if (risk === 'capped') this.stats.riskEventsCapped++;
    await this.reputation.record({ operatorId, code: 'rep_farm_active', sourceType: 'campaign', sourceId: campaignId, ts: lastSeenAt, runId, simulated });
    if (risk === 'capped') return false;
    if (this.announced.size >= ANNOUNCED_MAX) this.announced.clear();
    this.announced.add(campaignId);
    return true;
  }
  /** The events of farms that closed without them, or that are open and have not been found for a day. After a few failures
   *  in a row, or when the time is up, the rest waits for the next tick, which goes on there. */
  async _owed(active, t) {
    if (this.stopping) return;
    const until = this.now() + OWED_BUDGET_MS;
    const closed = (await this.campaigns.listOwed(t.nowIso, { timeoutMs: READ_TIMEOUT_MS })).filter(c => this.scopeRunId === null || runOf(c) === this.scopeRunId);
    // `active` is as the tick began: one that has closed since is charged here or by the next tick, and once
    const unseen = active.filter(c => c.lastSeenAt < t.staleIso && !this.announced.has(chargeOf(c)));
    let failures = 0;
    const order = inOrderFrom(this.owedFrom);
    for (const c of [...closed, ...unseen].sort((a, b) => order(a.campaignId, b.campaignId))) {
      if (failures >= OWED_FAILURES_MAX || this.stopping || this.now() >= until) { this.owedFrom = c.campaignId; return; }
      const done = await this._part(async () => { if (await this._charge(c, t) && c.owedUntil) await this.campaigns.update({ ...c, owedUntil: null }); });
      failures = done ? 0 : failures + 1;
    }
    this.owedFrom = '';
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
