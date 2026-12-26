// backend/agents/core/safety/governance/policy-cards.js
/**
 * Policy cards (spec section 8; plan e ruling 21): purpose, data (scope, layers, constitution), metrics, limitations. Every
 * number is read from where it already lives: the registry record (golden metrics, production evidence), the shared
 * appealMetrics result, the stored eval run, the stored fairness alerts. Nothing is recomputed here (E6). Missing pieces
 * are listed, never thrown. Appeal metrics are label-derived precision and so admin-read only (preflight F2): the caller
 * passes `appeals: null, appealsRestricted: true` for unauthenticated cards.
 */
const MAX_CONSTITUTION = 4000;

export function policyLimitations(p) {
  const out = [];
  if (p.mode === 'shadow' || p.mode === 'draft') out.push(`${p.mode === 'shadow' ? 'Shadow' : 'Draft'} mode: verdicts are recorded, never enforced.`);
  if (p.mode === 'retired') out.push('Retired: not evaluated.');
  const floor = p.promotionGates?.minProductionPositives ?? 20;
  const positives = p.metrics?.production?.positives;
  if (typeof positives === 'number' && positives < floor) out.push(`Fewer than ${floor} labelled production positives (${positives}): production precision is not established.`);
  if (p.metrics && p.metrics.precision === null) out.push('No golden-set precision recorded.');
  if ((p.layers || []).includes('llm_judge')) out.push('Uses the LLM judge in the uncertainty band (cost; non-deterministic; calibrated with gpt-4o-mini, not with a local model).');
  if (p.failMode === 'open') out.push('Fails open: when a required layer is degraded the policy does not escalate.');
  if (Array.isArray(p.pendingPackLayers) && p.pendingPackLayers.length) out.push(`Pack layers pending human approval: ${p.pendingPackLayers.join(', ')}.`);
  return out;
}

// Pack-imported policies often have no description: fall back to the constitution's first sentence (L10), still listed as missing.
const purposeOf = (p) => p.description || (typeof p.constitution === 'string' && p.constitution.trim() ? p.constitution.trim().split(/(?<=\.)\s/)[0].slice(0, 300) : null);

export function buildPolicyCard(policy, { appeals = null, appealsRestricted = false, fairnessAlerts = [], coverage = [], latestEval = null } = {}) {
  const m = policy.metrics || null;
  const golden = m && (m.precision !== undefined || m.recall !== undefined)
    ? { precision: m.precision ?? null, recall: m.recall ?? null, sampleSize: m.sampleSize ?? null, source: m.source ?? null, measuredAt: m.measuredAt ?? null }
    : null;
  const production = m?.production ?? null;
  const missing = [];
  if (!policy.description) missing.push('description');
  if (!golden) missing.push('golden metrics');
  if (!production) missing.push('production evidence');
  if (!appeals) missing.push(appealsRestricted ? 'appeal metrics (admin token)' : 'appeal metrics');
  if (!latestEval) missing.push('evaluation run');
  // Stored alert fields only: flags, kinds, buckets and the 2-dp ratio already published; never recomputed.
  const alerts = (fairnessAlerts || []).filter(a => (a.contributingPolicies || []).some(c => c.policyId === policy.policyId))
    .map(({ dimension, group, kind, basis, rate, ratio, size, referenceSize }) => ({ dimension, group, kind, basis, rate, ratio, size, referenceSize }))
    .map(a => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined)));
  return {
    kind: 'policy', policyId: policy.policyId, name: policy.name ?? policy.policyId, version: policy.version ?? null, mode: policy.mode ?? null,
    category: policy.category ?? null, severity: policy.severity ?? null, owner: policy.owner ?? null, purpose: purposeOf(policy),
    scope: policy.scope ?? null, layers: policy.layers ?? [], thresholds: policy.thresholds ?? null, failMode: policy.failMode ?? null,
    promotionGates: policy.promotionGates ?? null, constitution: typeof policy.constitution === 'string' ? policy.constitution.slice(0, MAX_CONSTITUTION) : null,
    metrics: { golden, production, appeals: appeals ?? null },
    evaluation: latestEval ? { latestRunId: latestEval.runId, finishedAt: latestEval.finishedAt ?? null, perPolicy: latestEval.perPolicy ?? null } : null,
    fairness: { alerts }, coverage, limitations: policyLimitations(policy),
    versions: (policy.versions || []).length + 1, updatedAt: policy.updatedAt ?? null, updatedBy: policy.updatedBy ?? null, missing
  };
}
