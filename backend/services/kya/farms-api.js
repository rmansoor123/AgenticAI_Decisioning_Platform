// backend/services/kya/farms-api.js — what the Agent Farms page and the operator's reputation card read (plan K3 Task 8a).
// Read only: nothing here finds, scores or changes anything. The rows come through the running K3 services, so without them
// there is no answer (503 migration_032_missing, or intelligence_off:<reason>). This module loads no K3 definition file
// (ruling R14): the rule and the reputation config are those of the running services.
import { ApiError } from './api-answers.js';
import { publicReason } from './public-codes.js';
import { CAMPAIGN_STATUSES } from './k3-tables.js';
import { farmView, farmDetailView } from './views.js';
import { KYA_POLICY_IDS } from './policies/kya-pack.js';

export const MEMBERS_SHOWN = 20;
export const EVENTS_SHOWN = 50;
/** As far back and as many as the reputation service reads. */
const HISTORY_DAYS = 365;
const EVENT_SCAN = 5000;
const DAY_MS = 24 * 3600e3;

export function intelligenceOf(getRuntime) {
  const rt = getRuntime?.() ?? null;
  if (rt?.intelligence) return rt.intelligence;
  const reason = publicReason(rt?.intelligenceStatus?.reason ?? rt?.coreStatus?.reason ?? 'kya_unavailable');
  throw new ApiError(reason === 'migration_032_missing' ? reason : `intelligence_off:${reason}`, 503);
}

/** Open ones first, then by the latest evidence. */
export async function listFarms({ intelligence, status, limit }) {
  const rows = (await Promise.all((status ? [status] : CAMPAIGN_STATUSES).map(s => intelligence.stores.campaigns.listWhere('status', s)))).flat()
    .sort((a, b) => a.status.localeCompare(b.status) || String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)) || a.campaignId.localeCompare(b.campaignId));
  return { status, total: rows.length, farms: rows.slice(0, limit).map(farmView) };
}

export async function readFarm({ intelligence, campaignId }) {
  const farm = await intelligence.stores.campaigns.get(campaignId);
  if (!farm) throw new ApiError('farm_not_found', 404);
  return farmDetailView(farm, intelligence.farms.rule(), MEMBERS_SHOWN);
}

/** The stored summary (none yet: unrated), the last events with what each weighs now after ageing (before the daily limit and
 *  the scaling of rate codes: `reasons` say what counted), and the latest restriction recommendation. `heldBack`: the score is
 *  low, but the recommendation of the last day came from the failed checks, so reputation added none. */
export async function readReputation({ services, intelligence, operatorId, nowMs }) {
  const operator = await services.stores.operators.get(operatorId);
  if (!operator) throw new ApiError('operator_not_found', 404);
  const { config } = intelligence.reputation;
  const [{ rows, truncated }, actions] = await Promise.all([
    intelligence.stores.reputationEvents.listByOperatorSince(operatorId, new Date(nowMs - HISTORY_DAYS * DAY_MS).toISOString(), EVENT_SCAN),
    services.stores.actions.listWhere('subjectId', operatorId)
  ]);
  const events = [...rows].sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, EVENTS_SHOWN)
    .map(e => ({ code: e.code, points: Number((e.weight * 0.5 ** (Math.max(0, nowMs - Date.parse(e.ts)) / DAY_MS / config.halfLifeDays)).toFixed(2)), ts: e.ts }));
  const summary = operator.reputation ?? null;
  const below = summary?.state === 'rated' && summary.score < config.recommendBelow;
  const latest = actions.filter(a => a.policyId === KYA_POLICY_IDS.RESTRICT).sort((a, b) => b.ts.localeCompare(a.ts))[0] ?? null;
  const from = latest?.verificationId ? 'failed_checks' : 'reputation';
  return {
    operatorId, status: operator.status, computed: summary !== null, state: summary?.state ?? 'unrated', score: summary?.score ?? null, computedAt: summary?.computedAt ?? null,
    reasons: (summary?.reasons ?? []).map(({ code, points, count }) => ({ code, points, count })),
    recommendBelow: config.recommendBelow, minAttributable: config.minAttributable, windowDays: config.windowDays, events, truncated: truncated || rows.length > EVENTS_SHOWN,
    recommendation: {
      below, heldBack: below && operator.status === 'active' && from === 'failed_checks' && nowMs - Date.parse(latest.ts) < DAY_MS,
      latest: latest && { ts: latest.ts, mode: latest.mode, outcome: latest.outcome, reasonCodes: [...(latest.reasonCodes ?? [])], from }
    }
  };
}
