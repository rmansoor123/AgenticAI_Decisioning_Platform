// backend/services/kya/monitor.js — the K1 KYA ingestion (spec §2 K1 "Kafka ingestion", plan K1 ruling 16): one serial poll
// loop over the two private topics (group kya-ingestion). By itself it writes nothing: a kya.requests event is checked against
// its kya_requests row (matched / unmatched), and both topics' payloads against their whitelists and value rules (rejectedBy
// unknown_field / unknown_type / value_invalid). With `verification` (plan K2 Task 4) a matched checkout is then verified, the
// pages of a matched browse are scanned, and lost checkouts are swept every SWEEP_EVERY_MS; with `settlement` payments.issuer is
// read too. `steer` (plan K5) is told to start its next batch, which nothing here waits for. These count their own failures: the counts here stay those of K1, and none of them backs the loop off. poll()
// empties the engine's buffer, so an event that cannot be checked (the store fails) is counted as failed and the batch goes on;
// a poll that fails backs the loop off (doubling, capped at 10 s). Nothing here stops the gateway.
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, PAYMENTS_ISSUER_TOPIC, MONITOR_GROUP, safeErrorCode } from './constants.js';
import { REQUEST_EVENT_KEYS, REGISTRY_EVENT_KEYS, REGISTRY_EVENT_TYPES, isRequestEvent, isRegistryEvent } from './events.js';

export const MONITOR_MAX_BACKOFF_MS = 10000;
export const SWEEP_EVERY_MS = 30000;
const CONSUMER = 'kya-monitor';
const hasOnly = (e, keys) => e !== null && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).every(k => keys.includes(k));

export class KyaStreamMonitor {
  constructor({ stores, streaming, verification = null, settlement = null, steer = null, groupId = MONITOR_GROUP, batch = 50, intervalMs = 500, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { stores, streaming, verification, settlement, steer, groupId, batch, intervalMs, clock, log });
    this.stats = { received: 0, requestEvents: 0, registryEvents: 0, matched: 0, unmatched: 0, rejected: 0, failed: 0, rejectedBy: {}, byType: {}, lastEventAt: null, lastFailureCode: null };
    this.timer = null; this.running = false; this.stopping = false; this.inflight = null; this.backoffMs = 0; this.groups = null; this.sweptAt = null; this.toScan = new Set();
    this.logged = new Set();
  }
  start() {
    if (this.running) return;
    this.groups = { requests: this.streaming.createConsumerGroup(this.groupId, KYA_REQUESTS_TOPIC), registry: this.streaming.createConsumerGroup(this.groupId, KYA_REGISTRY_TOPIC) };
    if (this.settlement) {
      try { this.groups.issuer = this.streaming.createConsumerGroup(this.groupId, PAYMENTS_ISSUER_TOPIC); this.settlement.issuerReady = () => Boolean(this.groups?.issuer?._kafkaConsumer); } catch (err) { this.settlement.failed(err); }
    }
    this.running = true; this.stopping = false;
    this._schedule(this.intervalMs);
  }
  _schedule(ms) {
    if (!this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      let next = this.intervalMs;
      this.inflight = this.tick().then((more) => { this.backoffMs = 0; if (more) next = 0; }, (err) => {
        this._failure(err);
        this.backoffMs = Math.min(this.backoffMs ? this.backoffMs * 2 : this.intervalMs, MONITOR_MAX_BACKOFF_MS);
        next = this.backoffMs;
      }).finally(() => { this.inflight = null; this._schedule(next); });
    }, ms);
    this.timer.unref?.();
  }
  /** Codes only, each logged once until a tick without a failure (tick() forgets them): a failure that returns is logged again. */
  _failure(err) {
    const code = safeErrorCode(err);
    this.stats.lastFailureCode = code;
    if (this.logged.has(code)) return;
    this.logged.add(code);
    try { this.log(`[kya] monitor failed: code=${code}`); } catch { /* logging never stops the loop */ }
  }
  _reject(code) { this.stats.rejected++; this.stats.rejectedBy[code] = (this.stats.rejectedBy[code] || 0) + 1; }

  /** One batch of each topic. Resolves true when a batch was full (more is probably waiting). A failed poll of one topic does
   *  not keep the other from being read; it is thrown at the end. */
  async tick() {
    let more = false; let failure = null;
    const failedBefore = this.stats.failed;
    for (const [group, check] of [[this.groups.requests, (e) => this.onRequest(e)], [this.groups.registry, (e) => this.onRegistry(e)]]) {
      let messages;
      try { messages = (await group.poll(CONSUMER, this.batch)) ?? []; } catch (err) { failure ??= { err }; continue; }
      if (messages.length >= this.batch) more = true;
      for (const m of messages) {
        if (this.stopping) return false;
        try { await check(m?.value); } catch (err) { this.stats.failed++; this._failure(err); }
      }
    }
    await this._k2(() => this.settlement?.retry({ stopped: () => this.stopping }));   // before the new events: what fails now waits for a later tick
    if (this.settlement && this.groups.issuer && await this._issuerBatch()) more = true;
    await this._scanPages();
    this.steer?.tick();
    if (this.stopping) return false;
    await this._sweep();
    if (failure) throw failure.err;
    if (this.stats.failed === failedBefore) this.logged.clear();
    return more;
  }
  /** Resolves true when the batch was full. A failure is the settlement's, not this loop's. */
  async _issuerBatch() {
    let messages;
    try { messages = (await this.groups.issuer.poll(CONSUMER, this.batch)) ?? []; } catch (err) { this.settlement.failed(err); return false; }
    for (const m of messages) {
      if (this.stopping) return false;
      await this._k2(() => this.settlement.onIssuer(m?.value));
    }
    return messages.length >= this.batch;
  }
  /** A part of K2: its failures are counted there and never change this loop. */
  async _k2(work) { try { await work(); } catch { /* counted there */ } }
  /** The pages of this tick's browse requests, after its checkouts: a hand-over is waiting for those. */
  async _scanPages() {
    const pageIds = [...this.toScan];
    this.toScan.clear();
    if (pageIds.length) await this._k2(() => this.verification.scanPages(pageIds, { stopped: () => this.stopping }));
  }
  /** The first sweep comes one interval after the first tick: after a restart the waiting events are read before it. */
  async _sweep() {
    const now = this.clock();
    this.sweptAt ??= now;
    if (now - this.sweptAt < SWEEP_EVERY_MS) return;
    this.sweptAt = now;
    const stopped = () => this.stopping;
    await this._k2(() => this.verification?.sweep({ stopped }));
    await this._k2(() => this.settlement?.sweep({ stopped }));
    await this._k2(() => this.verification?.sweepLater?.({ stopped }));
  }
  _seen(kind) { this.stats.received++; this.stats[kind]++; this.stats.lastEventAt = new Date(this.clock()).toISOString(); }
  async onRequest(e) {
    this._seen('requestEvents');
    if (!hasOnly(e, REQUEST_EVENT_KEYS)) return this._reject('unknown_field');
    if (!isRequestEvent(e)) return this._reject('value_invalid');
    const row = await this.stores.requests.get(e.requestId);
    if (row?.verdict !== e.verdict) { this.stats.unmatched++; return undefined; }
    this.stats.matched++;
    if (!this.verification) return undefined;
    if (row.route === 'checkout') await this._k2(() => this.verification.ingest(e.requestId, { event: e }));   // the sweep tries it again
    else if (row.route === 'browse') for (const pageId of row.pageIds ?? []) this.toScan.add(pageId);
    return undefined;
  }
  onRegistry(e) {
    this._seen('registryEvents');
    if (!hasOnly(e, REGISTRY_EVENT_KEYS)) return this._reject('unknown_field');
    if (!REGISTRY_EVENT_TYPES.includes(e.type)) return this._reject('unknown_type');
    if (!isRegistryEvent(e)) return this._reject('value_invalid');
    const type = e.type.replace('.', '_');
    this.stats.byType[type] = (this.stats.byType[type] || 0) + 1;
  }
  /** Waits for the event being checked (a store read is bounded), not for the rest of its batch. The engine keeps the groups. */
  async stop() {
    this.running = false; this.stopping = true;
    this.steer?.stop();
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.inflight;
  }
  status() { return { enabled: this.running, reason: this.running ? null : 'stopped', consumerReady: Boolean(this.groups?.requests?._kafkaConsumer && this.groups?.registry?._kafkaConsumer), ...this.stats, rejectedBy: { ...this.stats.rejectedBy }, byType: { ...this.stats.byType } }; }
}
