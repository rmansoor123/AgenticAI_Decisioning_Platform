// backend/services/ato/decide.js
/** Pure decision helpers (plan ATO-2 rulings 7, 14): the effective band and the rules that fire. Label-blind.
 *  Controller ruling P0: the grey-zone agent is RAISE-ONLY. BLOCK raises the band to high; ALLOW is recorded as the reason
 *  `agent_allow` and never lowers the band; any other verdict is recorded and keeps the band. */
import { readFileSync } from 'fs';
import { BAND_RANK } from '../../agents/core/account-security/bands.js';
import { STAGE_RANK } from '../../agents/core/account-security/kill-chain.js';
import { AUTH_EVENT_TYPES } from '../../agents/core/account-security/event-types.js';
import { ATO_POLICIES } from './policies/ato-pack.js';
import { deepFreeze } from './constants.js';

const RULES_URL = new URL('./config/ato-actions-v1.json', import.meta.url);
const ACTION_OF = new Map(ATO_POLICIES.map(p => [p.policyId, p.action]));
const bad = (why) => Object.assign(new Error(`invalid action rules: ${why}`), { code: 'action_rules_invalid' });

/** Any text -> a safe reason code (lower-case [a-z0-9_], at most 60 characters). */
export const reasonCode = (text) => String(text).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);

export function validateActionRules(cfg) {
  if (!cfg || typeof cfg.version !== 'string' || !Array.isArray(cfg.rules) || !cfg.rules.length) throw bad('shape');
  for (const r of cfg.rules) {
    if (!ACTION_OF.has(r.policyId)) throw bad(`unknown policy ${r.policyId}`);
    if (r.action === 'MODEL_BLEND' || ACTION_OF.get(r.policyId) === 'MODEL_BLEND') throw bad(`${r.policyId} is a scoring-layer policy, not an action`);   // preflight B-m3
    if (ACTION_OF.get(r.policyId) !== r.action) throw bad(`action ${r.action} does not match ${r.policyId}`);
    if (!Object.hasOwn(BAND_RANK, r.minBand)) throw bad('minBand');
    if (r.minStage !== undefined && !Object.hasOwn(STAGE_RANK, r.minStage)) throw bad('minStage');
    if (!Array.isArray(r.types) || !r.types.length || r.types.some(t => !AUTH_EVENT_TYPES.includes(t))) throw bad('types');
    if (typeof r.requiresSession !== 'boolean') throw bad('requiresSession');
  }
  return cfg;
}

export function loadActionRules(url = RULES_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('action rules are not readable JSON', { cause: err }), { code: 'action_rules_parse' }); }
  return deepFreeze(validateActionRules(parsed));
}
export const ACTION_RULES = loadActionRules();

/** Effective band = max(event band, chain band), then the agent verdict (raise-only). `chainStage` is accepted for the
 *  interface (callers pass the whole chain view) but no verdict depends on it since ruling P0. */
export function effectiveBandOf({ eventBand, chainBand, review = null }) {
  const chainHigher = BAND_RANK[chainBand] > BAND_RANK[eventBand];
  let band = chainHigher ? chainBand : eventBand;
  const reasons = [`event_${eventBand}`];
  if (chainHigher) reasons.push(`chain_${chainBand}`);
  const verdict = review?.verdict ?? null;
  if (verdict === 'BLOCK') {
    band = 'high';
    reasons.push('agent_block');
  } else if (verdict === 'ALLOW') {
    reasons.push('agent_allow');   // raise-only: an ALLOW never lowers the band
  } else if (verdict) {
    reasons.push(reasonCode(`agent_${verdict}`));
  }
  if (review?.status === 'skipped') reasons.push(reasonCode(`review_skipped_${review.reason}`));
  return { band, reasons };
}

export function firedRules(rules, { type, band, stage, hasSession }) {
  return rules.rules.filter(r => r.types.includes(type)
    && BAND_RANK[band] >= BAND_RANK[r.minBand]
    && (r.minStage === undefined || STAGE_RANK[stage] >= STAGE_RANK[r.minStage])
    && (!r.requiresSession || hasSession));
}
