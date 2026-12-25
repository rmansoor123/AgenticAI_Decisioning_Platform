// backend/services/payments/campaigns/hook.js — what ingestion asks per checkout (plan P4 rulings 12, 15): the hot counter
// seeds and (Task 8) the ACTIVE campaigns the checkout's keyed values belong to, as codes ('counter:<seed>', 'graph:<kind>').
// Never throws and never waits longer than the counters' own timeout. No raw value or key leaves it: the result and status()
// carry codes and counts only. A7: the result also carries the configured boost parameters (`boost`), so the executor boosts
// from the hook result and never imports the campaign config.
import { PARAMS } from '../../../agents/core/payment-risk/features.js';
import { INFRA_KINDS } from '../../../agents/core/payment-risk/hashing.js';
import { infraKeysOf, eventKeySource } from './keys.js';

const isSmall = (a) => Number.isFinite(a) && a <= PARAMS.smallAmount;
const SEED_RE = /^[a-z_]{1,32}$/;
const STATUSES = new Set(['ok', 'unavailable', 'off']);
const reasonCode = (r) => (typeof r === 'string' && /^[a-z0-9_]{1,40}$/.test(r) ? r : null);

export class IntelligenceHook {
  constructor({ hasher, counters = null, campaigns = null, config }) {
    Object.assign(this, { hasher, counters, campaigns, config });
    this.stats = { observed: 0, failed: 0, counterHits: 0, graphHits: 0 };
  }
  setCampaigns(campaigns) { this.campaigns = campaigns ?? null; }

  async observe(event) {
    this.stats.observed++;
    const version = this.config.version;
    const boost = this.config.boost ? { counterPoints: this.config.boost.counterPoints, capBand: this.config.boost.capBand, graphMinBand: this.config.boost.graphMinBand } : null;
    let keys;
    try { keys = infraKeysOf(this.hasher, eventKeySource(event)); } catch { this.stats.failed++; return { version, hits: [], counterStatus: 'unavailable', reason: 'keys_failed', boost }; }
    let counter = { hits: [], status: 'off', reason: null };
    if (this.counters) {
      try { counter = await this.counters.observe({ ts: event?.ts, keys, small: isSmall(event?.amount) }); } catch { counter = { hits: [], status: 'unavailable', reason: 'counters_failed' }; this.stats.failed++; }
    }
    let graph = [];
    try { graph = this.campaigns?.hitsFor?.(keys) ?? []; } catch { graph = []; }
    const counterHits = (Array.isArray(counter?.hits) ? counter.hits : []).filter(h => typeof h === 'string' && SEED_RE.test(h));
    const graphHits = (Array.isArray(graph) ? graph : []).filter(k => INFRA_KINDS.includes(k));
    const hits = [...counterHits.map(h => `counter:${h}`), ...graphHits.map(k => `graph:${k}`)].sort();
    this.stats.counterHits += counterHits.length;
    this.stats.graphHits += graphHits.length;
    return { version, hits, counterStatus: STATUSES.has(counter?.status) ? counter.status : 'unavailable', reason: reasonCode(counter?.reason), boost };
  }

  status() { return { ...this.stats, ...(this.counters?.status?.() || {}) }; }
}
