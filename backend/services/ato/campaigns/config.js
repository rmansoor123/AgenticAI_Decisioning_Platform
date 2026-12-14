// backend/services/ato/campaigns/config.js — the one campaign-detection config (plan ATO-4 rulings 14-15; F5).
import { readFileSync } from 'fs';
import { BAND_RANK } from '../../../agents/core/account-security/bands.js';
import { AUTH_EVENT_TYPES } from '../../../agents/core/account-security/event-types.js';
import { deepFreeze } from '../constants.js';

export const SEED_KINDS = Object.freeze(['ip', 'asn', 'device', 'bank']);
// Defined once (F5) in the constants-only kinds.js (store.js and neo4j-graph.js import it without loading this config).
import { EDGES } from './kinds.js';
export { EDGES, NETWORK_KINDS } from './kinds.js';
const CONFIG_URL = new URL('../config/ato-campaign-v1.json', import.meta.url);
const bad = (why) => Object.assign(new Error(`invalid campaign config: ${why}`), { code: 'campaign_config_invalid' });
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

export function validateCampaignConfig(c) {
  if (!c || typeof c.version !== 'string' || !c.version) throw bad('version');
  for (const k of SEED_KINDS) {
    const s = c.seeds?.[k];
    if (!s) throw bad(`seeds.${k}`);
    if (!intIn(s.minAccounts, 2, 1000)) throw bad(`seeds.${k}.minAccounts`);
    if (!intIn(s.windowMinutes, 1, 43200)) throw bad(`seeds.${k}.windowMinutes`);
    if (!Array.isArray(s.edges) || !s.edges.length || s.edges.some(e => !EDGES.has(e))) throw bad(`seeds.${k}.edges`);
  }
  // timeoutMs <= 150: never longer than the ingestion's own observe cap (ingestion.js CAMPAIGN_OBSERVE_MAX_MS); maxInFlight
  // bounds the counter observes still pending (a slow Redis cannot pile up work behind ingestion).
  if (!intIn(c.counters?.cap, 10, 10000) || !intIn(c.counters?.ttlSlackMinutes, 1, 1440) || !intIn(c.counters?.timeoutMs, 5, 150) || !intIn(c.counters?.maxInFlight, 1, 10000)) throw bad('counters');
  const g = c.graph;
  if (!g || !intIn(g.intervalMs, 60000, 3600000) || !intIn(g.horizonMinutes, 60, 43200) || !intIn(g.maxEvents, 100, 100000) || !intIn(g.maxShare, 2, 1000) || !intIn(g.minMembers, 2, 100) || !intIn(g.activeMinutes, 10, 43200) || !intIn(g.batch, 10, 5000) || !intIn(g.timeoutMs, 100, 60000) || !intIn(g.maxMembers, 2, 200)) throw bad('graph');
  const b = c.boost;
  if (!b || !intIn(b.points, 0, 30)) throw bad('boost.points');
  if (!Object.hasOwn(BAND_RANK, b.capBand) || BAND_RANK[b.capBand] >= BAND_RANK.high) throw bad('boost.capBand must be below high');
  if (!Array.isArray(b.kinds) || b.kinds.some(k => !SEED_KINDS.includes(k) || c.seeds[k].reportOnly)) throw bad('boost.kinds');
  if (!Array.isArray(b.raiseTypes) || b.raiseTypes.some(t => !AUTH_EVENT_TYPES.includes(t))) throw bad('boost.raiseTypes');
  return c;
}

export function loadCampaignConfig(url = CONFIG_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('campaign config is not readable JSON', { cause: err }), { code: 'campaign_config_parse' }); }
  return deepFreeze(validateCampaignConfig(parsed));
}
export const CAMPAIGN_CONFIG = loadCampaignConfig();
