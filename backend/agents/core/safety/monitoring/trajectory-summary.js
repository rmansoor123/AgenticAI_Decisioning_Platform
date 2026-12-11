// backend/agents/core/safety/monitoring/trajectory-summary.js
/**
 * The one summary shape for trajectory alerts and observations, used by the published `safety:trajectory:alert` event
 * and by the unauthenticated monitoring API. Allow-list: ids, agent id, signal types and severities, judge verdict
 * and score, counts, timestamps, the suggested-quarantine flag. Never judge rationale, tool names/arguments or agent output.
 */
export function summarizeAlert(a) {
  if (!a || typeof a !== 'object') return a;
  return {
    alertId: a.alertId, agentId: a.agentId, createdAt: a.createdAt, severity: a.severity,
    observationId: a.observationId ?? null, action: a.action ?? null, tier: a.tier ?? null,
    signals: (Array.isArray(a.signals) ? a.signals : []).map(s => ({ type: s?.type, severity: s?.severity })),
    judge: a.judge ? { verdict: a.judge.verdict, score: a.judge.score } : null,
    suggestion: a.suggestion ? { action: a.suggestion.action, requiresHumanApproval: a.suggestion.requiresHumanApproval === true, reason: a.suggestion.reason } : null
  };
}

export function summarizeObservation(o) {
  if (!o || typeof o !== 'object') return o;
  return {
    observationId: o.observationId, agentId: o.agentId, observedAt: o.observedAt, action: o.action ?? null, tier: o.tier ?? null,
    warming: o.warming, surprise: o.surprise ?? null, signals: Array.isArray(o.signals) ? o.signals.map(s => (typeof s === 'string' ? s : s?.type)) : [],
    judge: o.judge ? { verdict: o.judge.verdict, score: o.judge.score, skipped: o.judge.skipped === undefined ? undefined : String(o.judge.skipped).slice(0, 40) } : null, toolCount: Array.isArray(o.tools) ? o.tools.length : 0
  };
}
