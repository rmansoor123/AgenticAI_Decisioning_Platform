// backend/services/payments/campaigns/config.js — the versioned campaign config (plan P4 rulings 12-15), validated at load; a
// bad file fails the dynamic import in boot (campaigns OFF config_invalid:<code>), never the gateway. Defined once (F5).
// Loadable on its own: prevention never imports it (A7), so a bad campaign file can never break prevention.
// The version code has ONE definition, CAMPAIGN_VERSION in store.js (P4 final review M3): the file's version must equal it, so
// hook results (config.version) and stored campaign rows can never disagree. The direction is deliberate: the store (imported
// statically by the payments router and the run cleanup) never imports this file, so a bad campaign file cannot break them.
import { readFileSync } from 'fs';
import { INFRA_KINDS } from '../../../agents/core/payment-risk/hashing.js';
import { CAMPAIGN_VERSION } from './store.js';

const bad = (why) => Object.assign(new Error(`campaign_config:${why}`), { code: `campaign_config:${why}` });
const posInt = (v) => Number.isInteger(v) && v > 0;
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };

export function validateCampaignConfig(c) {
  if (c?.version !== CAMPAIGN_VERSION) throw bad('version');
  const k = c.counters || {};
  if (![k.cap, k.ttlSlackMinutes, k.timeoutMs, k.maxInFlight].every(posInt) || k.timeoutMs > 150) throw bad('counters');
  const seeds = c.seeds;
  if (!seeds || typeof seeds !== 'object' || Array.isArray(seeds)) throw bad('seeds');
  for (const [id, s] of Object.entries(seeds)) {
    if (!/^[a-z_]{1,32}$/.test(id) || !INFRA_KINDS.includes(s?.key) || !INFRA_KINDS.includes(s?.member) || s.key === s.member || !posInt(s.windowMinutes) || !posInt(s.minDistinct) || s.minDistinct < 2 || (s.smallAmountOnly !== undefined && typeof s.smallAmountOnly !== 'boolean')) throw bad(`seed_${id}`);
  }
  const g = c.graph || {};
  if (![g.tickMs, g.firstTickMs, g.readDays, g.readLimit, g.batch, g.txTimeoutMs, g.maxShare, g.sharedLimit, g.minMembers, g.maxMembers, g.activeHours].every(posInt) || g.minMembers < 2 || g.batch > 1000) throw bad('graph');
  for (const [kind, s] of Object.entries(g.seeds || {})) if (!INFRA_KINDS.includes(kind) || kind === 'account' || !posInt(s?.windowDays) || !posInt(s?.minAccounts) || s.minAccounts < 2) throw bad(`graph_seed_${kind}`);
  if (g.reportOnly !== undefined && (!Array.isArray(g.reportOnly) || !g.reportOnly.every(x => INFRA_KINDS.includes(x)))) throw bad('graph_report_only');
  const b = c.boost || {};
  if (!posInt(b.counterPoints) || b.counterPoints > 30 || b.capBand !== 'grey' || b.graphMinBand !== 'grey') throw bad('boost');
  return c;
}

export const CAMPAIGN_CONFIG = deepFreeze(validateCampaignConfig(JSON.parse(readFileSync(new URL('../config/pay-campaign-v1.json', import.meta.url), 'utf8'))));
