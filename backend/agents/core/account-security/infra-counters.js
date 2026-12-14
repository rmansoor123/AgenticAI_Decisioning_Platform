// backend/agents/core/account-security/infra-counters.js
/**
 * Real-time cross-account infrastructure counters (plan ATO-4 rulings 13-14). Domain-neutral; the store is injected
 * (Redis in production, an in-memory double in evaluation). Each counter is the set of DISTINCT accounts (keyed hashes)
 * that touched one keyed infrastructure value the qualifying way, scored by event time; a value is hot when its seed rule
 * is met inside its window. Members and keys are keyed hashes only. Never throws: a store failure or a slow store
 * (timeoutMs) answers { hits: [], status: 'unavailable', reason }. In-flight cap: an observe that timed out keeps its store
 * calls running until they settle; while maxInFlight of them are pending, a new observe answers reason 'overloaded' at once
 * without touching the store (a slow store cannot pile up work behind the caller).
 */
import { INFRA_EDGE_OF } from './infra-edges.js';

const TIMEOUT = Symbol('timeout');
// the one event -> edge map (F5), shared with the graph job; an edge outside seeds.<kind>.edges is only counted, never added
const CONTRIBUTES = INFRA_EDGE_OF;

export class InfraCounters {
  constructor({ store, hasher, config, accountField = 'accountId', timeoutMs = config?.counters?.timeoutMs ?? 50, maxInFlight = config?.counters?.maxInFlight ?? 256 }) {
    Object.assign(this, { store, hasher, config, accountField, timeoutMs, maxInFlight });
    this.inFlight = 0;
    this.stats = { countersObserved: 0, countersUnavailable: 0, countersTimeouts: 0, countersOverloaded: 0, countersLastFailureCode: null, hotHits: { ip: 0, device: 0, bank: 0 } };
  }

  _keys(e) {
    const seeds = this.config.seeds;
    const net = e.networkType ?? null;
    return {
      ip: e.ip && seeds.ip.networkTypes.includes(net) ? this.hasher.key('ip', e.ip) : null,
      asn: e.asn && seeds.asn.networkTypes.includes(net) ? this.hasher.key('asn', e.asn) : null,
      device: e.deviceKey ?? null,
      bank: e.bankKey ?? null
    };
  }

  async _observe(e) {
    const seeds = this.config.seeds;
    const member = this.hasher.key('account', e[this.accountField]);
    const ts = Date.parse(e.ts);
    const keys = this._keys(e);
    const contributes = e.blocked ? {} : (CONTRIBUTES[e.type] || {});
    const counts = {};
    await Promise.all(Object.entries(keys).filter(([, k]) => k).map(async ([kind, k]) => {
      const s = seeds[kind];
      const windowMs = s.windowMinutes * 60000;
      const counterKey = `${kind}:${k}`;
      counts[kind] = contributes[kind] && s.edges.includes(contributes[kind])
        ? await this.store.addAndCount(counterKey, member, ts, { windowMs, ttlSec: (s.windowMinutes + this.config.counters.ttlSlackMinutes) * 60, cap: this.config.counters.cap })
        : await this.store.count(counterKey, ts - windowMs);
    }));
    const hits = this.config.boost.kinds.filter(k => !seeds[k].reportOnly && (counts[k] ?? 0) >= seeds[k].minAccounts).sort();
    for (const k of hits) this.stats.hotHits[k] = (this.stats.hotHits[k] || 0) + 1;
    return { hits, counts, status: 'ok', reason: null };
  }

  async observe(event) {
    this.stats.countersObserved++;
    if (this.inFlight >= this.maxInFlight) { this.stats.countersOverloaded++; return this._unavailable('overloaded'); }
    let timer;
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs); timer.unref?.(); });
      this.inFlight++;
      // released when the store work settles (not when the race does): a timed-out observe still counts until then
      const work = Promise.resolve().then(() => this._observe(event)).finally(() => { this.inFlight--; });
      work.catch(() => {});
      const r = await Promise.race([work, late]);
      if (r === TIMEOUT) { this.stats.countersTimeouts++; return this._unavailable('timeout'); }
      return r;
    } catch (err) {
      return this._unavailable(String(err?.code || 'store_error').slice(0, 40));
    } finally {
      clearTimeout(timer);
    }
  }

  _unavailable(reason) {
    this.stats.countersUnavailable++;
    this.stats.countersLastFailureCode = reason;
    return { hits: [], counts: {}, status: 'unavailable', reason };
  }

  status() { return { ...this.stats, countersInFlight: this.inFlight, hotHits: { ...this.stats.hotHits } }; }
}
