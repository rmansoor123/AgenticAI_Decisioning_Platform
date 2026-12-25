// backend/services/kya/behaviour/observer.js — watches a verified agent checkout at the moment Payments scores it (plan K3 Task 4,
// ruling S1; called by trust-resolver.js only). Every value of the purchase is hashed with KYA's own key and kinds before anything
// else sees it. Then: the reads and the operator's facts, the counters, the features, and last the kya_behaviour row.
//  * It never throws and never waits longer than it is told: a caller gets the two numbers only when everything worked, the row
//    included, in time; otherwise a code. So the numbers of an answer are always on a stored row.
//  * Work that was too late goes on and its row says so (`partial`, observer_timeout). At most `maxPending` checkouts are worked on
//    at any time, one more is not observed, and one keeps its place until every read it started has settled; after `lateMs` no row is started any more. stop() takes no new ones and settles when the
//    open ones are done.
//  * The same checkout again (Payments' retry, a redelivery) shares the work in progress or is answered from its row, as it was
//    answered the first time: nothing is counted twice.
//  * A checkout of a run from before K3 (earlier-runs.js) that is delivered again gets no row and is not counted: such a run stays as it is.
//  * The model (plan K3 Task 6) is asked after the row is stored and the answer has left, so it costs an answer neither numbers nor time.
//    Its part and the decision with it are then written on the row. Until then, and for good if the process ends in between, `model` is
//    null: not scored. A later call for the checkout is answered from the row and never scores it. Only a row with all its features
//    whose answer was in time is scored. The checkout keeps its place until its request has ended (the scorer gives up on one after a
//    second); at most half of the places are used for scoring, so a slow model leaves the others to new checkouts.
// Codes and counts only in the status; no value of a purchase is ever logged.
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { BEHAVIOUR_VERSION, behaviourFeatures, familyEvidence, toVector } from '../../../agents/core/agent-identity/behaviour-features.js';
import { baseActionOf, selectKyaActions } from '../actions.js';
import { blendDecision } from '../model/decision.js';
import { safeErrorCode } from '../constants.js';
import { assertTimeoutMs } from '../timeouts.js';
import { mayBeEarlier } from './earlier-runs.js';
import { behaviourIdFor } from './ids.js';

export const OBSERVE_TIMEOUT_MS = 80;
export const MAX_PENDING = 16;
export const LATE_MS = 5000;
const DAY_MS = 24 * 3600e3;
const LATENCY_WINDOW = 1000;
const LATE = 'observer_timeout';
const EARLIER = 'run_before_k3';
const fault = (code) => Object.assign(new Error(code), { code });
const isText = (v) => typeof v === 'string' && v !== '' && v.length <= 200;

/** What Payments sent, or a refusal: a missing value would make two checkouts look unrelated. */
function checkPurchase(p) {
  if (!isIsoTs(p?.ts) || ![p.instrument, p.issuerRange, p.device, p.destination].every(isText) || !Number.isSafeInteger(p.units) || p.units < 1 || typeof p.resale !== 'boolean') throw fault('purchase_invalid');
  return p;
}
/** The highest evidence of the families that one checkout can judge, 0-1. The others are the farm job's (ruling S28): what
 *  tells a farm from an honest group order is unknown here. */
const riskOf = (families) => Number(Math.max(0, ...Object.values(families).filter(f => f.groupUnknown !== true).map(f => f.value)).toFixed(4));
const NO_FACTS = Object.freeze({ answered: null, declined: null, operatorReputation: null });
const unavailable = (reason) => ({ status: 'unavailable', reason });

export class BehaviourObserver {
  /** `actionsConfig`: KYA_ACTIONS_CONFIG plus `reviewFromLevel`. `config`: the behaviour config. `farmIndex`: { activeFarmOf(row) }, asked
   *  from memory (FarmService). `scorer`: createKyaModelScorer's, or null; `policyMode`: () => the mode of TS-KYA-MODEL. */
  constructor({ counters, hasher, stores, behaviour, facts, config, actionsConfig, farmIndex = null, scorer = null, policyMode = () => 'shadow', clock = Date.now, countersAvailable = () => true, timeoutMs = OBSERVE_TIMEOUT_MS, maxPending = MAX_PENDING, lateMs = LATE_MS, now = () => performance.now() }) {
    Object.assign(this, { counters, hasher, stores, behaviour, facts, config, actionsConfig, farmIndex, scorer, policyMode, clock, countersAvailable, timeoutMs: assertTimeoutMs(timeoutMs), maxPending, lateMs, now });
    this.flights = new Map();   // behaviour id -> { work, done, late, startedAt, reads, scoring, unscored }
    this.stopping = false;
    this.scoring = 0;   // flights that ask the model
    this.maxScoring = Math.max(1, Math.floor(maxPending / 2));
    this.latencies = [];
    this.stats = { observed: 0, ok: 0, partial: 0, unavailable: 0, repeated: 0, timeouts: 0, overloaded: 0, lateRows: 0, failed: 0, modelRowsFailed: 0, codes: {}, lastFailureCode: null };
  }

  /** `verification`, `mandate`: the rows the trust answer was made from; `counterparty`: who sold, checked against the reservation;
   *  `purchase`: the block Payments sent. -> { status: 'ok', reason: null, behaviourRisk, operatorReputation } or
   *  { status: 'partial' | 'unavailable', reason }. */
  async observe(input, { waitMs = this.timeoutMs } = {}) {
    const startedAt = this.now();
    this.stats.observed++;
    let answer;
    try { answer = await this._answer(input, waitMs); } catch (err) { answer = this._failed(err); }
    this.latencies.push(this.now() - startedAt);
    if (this.latencies.length > LATENCY_WINDOW) this.latencies.shift();
    this.stats[answer.status]++;
    if (answer.reason) this.stats.lastFailureCode = answer.reason;
    return answer;
  }

  async _answer(input, waitMs) {
    const id = behaviourIdFor(input.verification.requestId);
    let flight = this.flights.get(id);
    if (!flight) {
      const tell = () => this.counters.arrived?.(input.purchase?.ts);   // of a late one, also when it is not worked on
      if (this.stopping) { tell(); return unavailable('stopped'); }
      if (this.flights.size >= this.maxPending) { tell(); this.stats.overloaded++; return unavailable('observer_overloaded'); }
      flight = { late: false, told: false, startedAt: this.now(), reads: [], scoring: false, unscored: null };
      this.flights.set(id, flight);
      flight.work = Promise.resolve().then(() => this._run(id, flight, input)).catch((err) => { if (!flight.told) tell(); return this._failed(err); });
      flight.done = flight.work.then(() => (flight.unscored ? this._score(flight.unscored, flight) : undefined));
      flight.done.then(() => this._readsDone(flight)).then(() => { this.flights.delete(id); if (flight.scoring) this.scoring--; });
    }
    if (flight.late) return unavailable(LATE);   // as the first caller was answered
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => { flight.late = true; this.stats.timeouts++; resolve(unavailable(LATE)); }, Math.max(0, waitMs)); });
    try { return await Promise.race([flight.work, late]); } finally { clearTimeout(timer); }
  }

  /** Settles when no read of the flight is open. One that settles can have started another. */
  async _readsDone({ reads }) {
    for (let n = -1; n < reads.length;) { n = reads.length; await Promise.all(reads); }
  }

  /** Every read belongs to its flight from the moment it starts, whatever becomes of the others. */
  _watchOf(flight) { return (read) => { flight.reads.push(Promise.resolve(read).then(() => {}, () => {})); }; }

  _failed(err) {
    this.stats.failed++;
    const code = safeErrorCode(err);
    this.stats.lastFailureCode = code;   // also of work nobody waits for any more
    return unavailable(code);
  }

  async _run(id, flight, { verification: v, mandate, counterparty, purchase }) {
    const until = this.now() + this.lateMs;
    const p = checkPurchase(purchase);
    const key = (kind, value) => this.hasher.hash(kind, value);
    const row = {
      behaviourId: id, requestId: v.requestId, checkoutId: v.checkoutId, ts: p.ts, operatorId: v.operatorId, agentId: v.agentId, keyRef: v.keyRef,
      principalKey: mandate?.principalHash ?? null, instrumentKey: key('instrument', p.instrument), deviceKey: key('device', p.device), destinationKey: key('destination', p.destination),
      issuerRangeKey: key('issuer_range', p.issuerRange), promoKey: null, counterpartyKey: key('counterparty', counterparty),
      amountCents: v.amountCents, units: p.units, resale: p.resale, principalNew: null, runId: v.runId ?? null, simulated: v.simulated === true
    };
    const watch = this._watchOf(flight);
    const facts = (async () => this.facts.of(row, { watch }))().catch(err => ({ ...NO_FACTS, failed: safeErrorCode(err) }));
    watch(facts);
    const [stored, request, credential] = await Promise.all([this.behaviour.get(id, { watch }), this.stores.requests.get(v.requestId, { watch }), mandate?.credentialId ? this.stores.credentials.get(mandate.credentialId, { watch }) : null]);
    if (!stored && mayBeEarlier(v, this.clock()) && !await this.behaviour.hasRun(v.runId, { watch })) {
      this.counters.arrived?.(p.ts);
      this.stats.codes[EARLIER] = (this.stats.codes[EARLIER] ?? 0) + 1;
      return unavailable(EARLIER);
    }
    flight.told = true;   // by its first delivery, or by counting it below
    if (stored) { this.stats.repeated++; return this._again(stored); }
    row.promoKey = request?.promoKey ?? null;
    if (credential?.enrolledAt) row.principalNew = Date.parse(p.ts) - Date.parse(credential.enrolledAt) < DAY_MS;
    const [counted, known] = await Promise.all([this.counters.observe(row), facts]);

    const { raw, codes } = behaviourFeatures({ counts: counted.counts, facts: { ...(counted.outOfTime ? NO_FACTS : { answered: known.answered, declined: known.declined }), mandateHeadroom: v.headroom } });   // the answers are those of now
    if (counted.outOfTime) codes.push(counted.catchingUp ? 'stream_catching_up' : 'event_out_of_time');
    if (counted.status !== 'ok') { codes.push('counters_unavailable'); this.stats.lastFailureCode = counted.reason; }
    if (known.failed) { codes.push('facts_unavailable'); this.stats.lastFailureCode = known.failed; }
    if (!row.principalKey) codes.push('principal_missing');
    const usable = counted.status === 'ok';
    const complete = codes.length === 0;
    if (counted.capped) codes.push('counter_capped');   // that feature is missing; the others stand
    for (const c of codes) this.stats.codes[c] = (this.stats.codes[c] ?? 0) + 1;
    const base = baseActionOf(selectKyaActions(v, { operatorFailures: 0 }, this.actionsConfig));
    const farm = this.farmIndex?.activeFarmOf(row) ?? null;
    const mode = this.policyMode();
    /** Recorded in every mode; the answer does not hold it (ruling S4). */
    const decide = (model) => { const { would, raised, reasons } = blendDecision({ base, model, farm, mode }); return { base, would, raised, mode, reasons }; };
    const model = codes.length ? this._notScored('features_incomplete') : this.scoring >= this.maxScoring ? this._notScored('model_places_taken') : null;
    if (this.scorer && !model) { flight.scoring = true; this.scoring++; }
    Object.assign(row, {
      features: usable ? raw : null, families: usable ? familyEvidence(raw, this.config) : null, operatorReputation: known.operatorReputation, codes, featuresVersion: BEHAVIOUR_VERSION,
      status: !usable ? 'unavailable' : complete ? 'ok' : 'partial', model, farmId: farm?.campaignId ?? null, decision: decide(model)
    });
    const written = await this._store(row, flight, until);
    if (this.scorer && !written.model) flight.unscored = { row: written, decide };
    return this._again(written);
  }

  /** The model's part of a row that is not sent to it, or null without a model. A count that is withheld, failed or capped looks like nothing
   *  the model has learned from. */
  _notScored(reason) {
    if (!this.scorer) return null;
    this.scorer.skipped(reason);
    return { status: 'unavailable', score: null, band: null, version: this.scorer.version };
  }

  /** Asks the model about a stored and answered row and writes its part. Never throws. The row is only updated: one that was deleted meanwhile
   *  does not come back. */
  async _score({ row, decide }, flight) {
    let a;
    try { a = await this.scorer.score(toVector(row.features), { watch: this._watchOf(flight) }); } catch (err) { this.stats.lastFailureCode = safeErrorCode(err); }
    const model = a?.status === 'ok' ? { status: 'ok', score: a.score, band: a.band, version: a.version } : { status: 'unavailable', score: null, band: null, version: this.scorer.version };
    try { await this.behaviour.update({ ...row, model, decision: decide(model) }); } catch (err) { this.stats.modelRowsFailed++; this.stats.lastFailureCode = safeErrorCode(err); }
  }

  /** The row is what a later call for this checkout is answered from, so it says when nobody waited for it any more, also when that
   *  happened during the write. -> the row as it is stored */
  async _store(row, flight, until) {
    const tooLate = () => ({ ...row, status: row.status === 'ok' ? 'partial' : row.status, codes: [...row.codes, LATE], model: row.model ?? this._notScored('no_time_left') });
    if (this.now() >= until) throw fault('observer_expired');
    let stored = flight.late ? tooLate() : row;
    await this.behaviour.put(stored);
    if (flight.late) { this.stats.lateRows++; if (stored === row) { stored = tooLate(); await this.behaviour.put(stored); } }
    return stored;
  }

  _again({ status, codes, families, operatorReputation }) {
    if (status !== 'ok') return { status, reason: codes?.find(c => c !== 'counter_capped') ?? null };
    return { status, reason: null, behaviourRisk: riskOf(families), operatorReputation };
  }

  /** Counts a checkout that is not observed because KYA's own reads left too little time. `ts`: its time. Nobody has looked whether it
   *  has a row, so a late one counts as new. */
  skippedNoBudget(ts) {
    this.counters.arrived?.(ts);
    this.stats.codes.skipped_no_budget = (this.stats.codes.skipped_no_budget ?? 0) + 1;
  }

  /** Why no checkout gets numbers now, or null: the counters' store is away, or every place is held by work that does not end (a
   *  write that never settles holds its place until a restart), or no checkout has come since the start, or the stream is catching up. */
  _unavailableReason() {
    if (!this.countersAvailable()) return 'redis_unavailable';
    const old = this.now() - this.lateMs;
    if (this.flights.size >= this.maxPending && [...this.flights.values()].every(f => f.startedAt <= old)) return 'observer_stuck';
    if (this.counters.waiting?.()) return 'waiting_for_traffic';
    return this.counters.catchingUp?.() ? 'stream_catching_up' : null;
  }

  /** No new checkout from now on; settles when the open ones have their row and its model part, or have failed. Never rejects. */
  async stop() {
    this.stopping = true;
    await Promise.all([...this.flights.values()].map(f => f.done));
  }

  status() {
    const unavailableReason = this._unavailableReason();
    return { ...this.stats, lateEvents: this.counters.lateEvents?.() ?? 0, available: unavailableReason === null, unavailableReason, codes: { ...this.stats.codes }, pending: this.flights.size, observeMs: percentiles(this.latencies) };
  }
}
