// backend/evaluation/ato/datasets.js
/**
 * Calibration datasets (plan ATO-2 ruling 3): one seeded simulator plan per seed on synthetic sellers, replayed through
 * the real ingestion; every scored event's raw features and signals are captured once (features do not depend on the
 * weights). Rows reference ground truth by label id only; the label's attack type stays in `labels` (evaluation-only).
 */
import { CITIES } from '../../agents/core/account-security/geo.js';
import { SCORED_TYPES } from '../../agents/core/account-security/features.js';
import { planRun, CAMPAIGN_TYPES } from '../../services/ato/simulator/plan.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { replayPlan } from './replay.js';

export const DEFAULT_ANCHOR = '2026-12-01T12:00:00.000Z';
export const DATASET_DEFAULTS = Object.freeze({ sellers: 30, minutes: 60, historyDays: 14 });
export const ACCOUNT_TAKEOVER_TYPES = Object.freeze(['phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue']);
const COUNTRIES = Object.freeze([...new Set(CITIES.map(c => c.country))].sort());

export function syntheticSellers(count, seed) {
  return Array.from({ length: count }, (_, i) => ({ sellerId: `SLR-CAL-${seed}-${String(i + 1).padStart(3, '0')}`, country: COUNTRIES[(seed + i) % COUNTRIES.length] }));
}

export function planFor(seed, { sellers = DATASET_DEFAULTS.sellers, minutes = DATASET_DEFAULTS.minutes, historyDays = DATASET_DEFAULTS.historyDays, anchor = DEFAULT_ANCHOR, campaigns = CAMPAIGN_TYPES } = {}) {
  return planRun({ runId: `CAL-${seed}`, seed, sellers: syntheticSellers(sellers, seed), anchorMs: Date.parse(anchor), minutes, historyDays, campaigns: [...campaigns] });
}

export async function buildDataset(seed, opts = {}) {
  const plan = planFor(seed, opts);
  const features = new Map();
  await replayPlan({ plan, weights: ATO_WEIGHTS, capture: (eventId, f) => features.set(eventId, f) });
  const labelOf = new Map();
  for (const l of plan.labels) for (const id of l.eventIds) labelOf.set(id, l.labelId);
  const rows = plan.events.filter(e => SCORED_TYPES.has(e.type) && features.has(e.eventId)).map(e => ({
    eventId: e.eventId, sellerId: e.sellerId, type: e.type, ts: e.ts,
    raw: features.get(e.eventId).raw, signal: features.get(e.eventId).signal, labelId: labelOf.get(e.eventId) ?? null
  }));
  return {
    seed, runId: plan.runId, events: plan.events.length, rows,
    labels: plan.labels.map(l => ({ labelId: l.labelId, attackType: l.attackType, sellerId: l.sellerId })),
    campaigns: plan.campaigns.map(c => c.type), skipped: plan.skipped.map(s => s.type)
  };
}
