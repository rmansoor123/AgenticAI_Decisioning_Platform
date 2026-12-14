// backend/services/ato/overview.js — the ATO Overview's open aggregates (no ids, no IPs, no contact data).
import { percentiles } from '../../agents/core/account-security/stats.js';
import { KILL_CHAIN_STAGES } from '../../agents/core/account-security/kill-chain.js';
import { OUTCOMES } from './constants.js';

const isBounds = (b) => b && Number.isFinite(b.greyFrom) && Number.isFinite(b.highFrom);

export function summarizeEvents(events, { truncated = false } = {}) {
  const byType = {};
  const bands = { low: 0, grey: 0, high: 0 };
  const histogram = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, to: i === 9 ? 100 : i * 10 + 9, count: 0 }));
  const weightsVersions = {};
  const runs = new Set();
  const ms = [];
  const boundsSeen = new Map();   // "greyFrom/highFrom" -> count (numbers only; anything else is ignored)
  let scored = 0;
  for (const e of events) {
    byType[e.type] = (byType[e.type] || 0) + 1;
    if (e.runId) runs.add(e.runId);
    const s = e.score;
    if (!s) continue;
    scored++;
    bands[s.band] = (bands[s.band] || 0) + 1;
    if (Number.isFinite(s.value)) histogram[Math.min(9, Math.max(0, Math.floor(s.value / 10)))].count++;
    weightsVersions[s.weightsVersion] = (weightsVersions[s.weightsVersion] || 0) + 1;
    if (Number.isFinite(s.computedMs)) ms.push(s.computedMs);
    if (isBounds(s.bands)) { const k = `${s.bands.greyFrom}/${s.bands.highFrom}`; boundsSeen.set(k, (boundsSeen.get(k) || 0) + 1); }
  }
  return { events: events.length, scored, byType, bands, bandBounds: commonBounds(boundsSeen), histogram, weightsVersions, runs: runs.size, latencyMs: percentiles(ms), truncated };
}

/** m1: the band bounds most scores in the window recorded (the live ThresholdManager bands), so the UI colours the
 *  histogram with them; ties go to the first seen. null when no score recorded bounds. */
function commonBounds(seen) {
  let best = null;
  for (const [k, n] of seen) if (!best || n > best[1]) best = [k, n];
  if (!best) return null;
  const [greyFrom, highFrom] = best[0].split('/').map(Number);
  return { greyFrom, highFrom };
}

const OUTCOME_KEYS = OUTCOMES;
const zeroOutcomes = () => Object.fromEntries(OUTCOME_KEYS.map(k => [k, 0]));

/** Actions in a window by policy, outcome and mode (open: counts only, no ids). */
export function summarizeActions(actions, { truncated = false } = {}) {
  const byOutcome = zeroOutcomes();
  const byPolicy = {};
  for (const a of actions) {
    const p = (byPolicy[a.policyId] ||= { ...zeroOutcomes(), modes: {} });
    if (OUTCOME_KEYS.includes(a.outcome)) { p[a.outcome]++; byOutcome[a.outcome]++; }
    p.modes[a.mode] = (p.modes[a.mode] || 0) + 1;
  }
  return { total: actions.length, byOutcome, byPolicy, truncated };
}

/** A chain counts in the funnel only once it has a stage and a score (kill-chain-v2: a row holding only pre-access
 *  context is stage NONE / score 0 and is excluded). */
const isLiveChain = (c) => c && c.stage !== 'NONE' && Number(c.score) > 0;

/** Kill chains active in a window: chains with each stage in their hits, overall; and among chains that reached ACCESS,
 *  the stages at or after their first ACCESS (the ordered-chain rule: earlier changes are context, not progression). */
export function summarizeChains(chains, { truncated = false } = {}) {
  const zero = () => Object.fromEntries(KILL_CHAIN_STAGES.map(s => [s, 0]));
  const funnel = zero();
  const funnelFromAccess = zero();
  let withAccess = 0;
  const live = chains.filter(isLiveChain);
  for (const c of live) {
    const hits = Array.isArray(c.hits) ? c.hits : [];
    const stages = new Set(hits.map(h => h.stage));
    for (const s of KILL_CHAIN_STAGES) if (stages.has(s)) funnel[s]++;
    const accessTs = hits.filter(h => h.stage === 'ACCESS').map(h => String(h.ts)).sort()[0];
    if (accessTs === undefined) continue;
    withAccess++;
    const after = new Set(hits.filter(h => String(h.ts) >= accessTs).map(h => h.stage));
    for (const s of KILL_CHAIN_STAGES) if (after.has(s)) funnelFromAccess[s]++;
  }
  return { chains: live.length, withAccess, funnel, funnelFromAccess, truncated };
}

/** Open /overview recovery aggregates (plan ATO-3 ruling 21): counts only, never ids. */
export function summarizeRecovery(cases, { truncated = false } = {}) {
  const out = { open: 0, inReview: 0, resolved: { recovered: 0, false_positive: 0, aborted: 0 }, fundsLostCases: 0, fundsLostUsd: 0, truncated };
  for (const c of cases) {
    if (c.status === 'OPEN') out.open++;
    else if (c.status === 'IN_REVIEW') out.inReview++;
    else if (Object.hasOwn(out.resolved, c.recovery?.outcome)) out.resolved[c.recovery.outcome]++;
    if (c.recovery?.fundsLost) { out.fundsLostCases++; out.fundsLostUsd += c.recovery.fundsLost.amountUsd || 0; }
  }
  out.fundsLostUsd = Math.round(out.fundsLostUsd * 100) / 100;
  return out;
}

/** Open /overview campaign counts (plan ATO-4 ruling 20): counts only, never ids, members or keys. */
export function summarizeCampaigns(campaigns, { nowMs, activeMinutes }) {
  const activeFrom = new Date(nowMs - activeMinutes * 60000).toISOString();
  const dayAgo = new Date(nowMs - 86400000).toISOString();
  const active = campaigns.filter(c => c.status === 'ACTIVE' && c.lastSeenAt >= activeFrom);
  return { active: active.length, closed24h: campaigns.filter(c => c.status === 'CLOSED' && String(c.updatedAt) >= dayAgo).length, accountsInActive: new Set(active.flatMap(c => c.members || [])).size };
}
