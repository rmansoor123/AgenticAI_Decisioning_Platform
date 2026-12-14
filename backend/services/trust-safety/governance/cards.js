// backend/services/trust-safety/governance/cards.js
/** Policy cards for the live registry: registry record + shared appeal metrics (admin only, F2) + latest stored fairness
 *  alerts + coverage items + latest golden eval run (by reference). Read-only; nothing is recomputed (E6). */
import { buildPolicyCard } from '../../../agents/core/safety/governance/policy-cards.js';
import { appealMetrics } from '../../../agents/core/safety/governance/appeal-metrics.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE } from '../../../agents/core/safety/governance/coverage-core.js';
import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE } from './coverage-marketplace.js';
import { governanceFor } from './services.js';
import { extensionCoverage, extensionControls } from './extensions.js';

const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const soft = async (fn, fallback) => { try { return await fn(); } catch (err) { if (isMissingPhaseETable(err)) return fallback; throw err; } };

/** `includeAppeals` is true only for an admin-read caller (label-derived precision is gated like /labels/metrics). */
export async function policyCardsFor(rt, { now = Date.now(), includeAppeals = false, policyId = null } = {}) {
  const policies = rt.registry.list().filter(p => !policyId || p.policyId === policyId);
  const g = governanceFor(rt);
  let labels = [];
  let appeals = null;
  if (includeAppeals) {
    labels = await rt.labelStore.list({ sinceIso: new Date(now - 30 * 86_400_000).toISOString(), limit: 20000 });
    appeals = await soft(() => g.appeals.list({ limit: 500 }), null);
  }
  // Both fairness scopes feed the alerts; a card names only its own policies' alerts (contributingPolicies).
  const [fm, fa] = await Promise.all([soft(() => g.fairnessStore.latest({ scope: 'marketplace' }), null), soft(() => g.fairnessStore.latest({ scope: 'ato' }), null)]);
  const matrix = buildCoverageMatrix({ mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE, ...extensionCoverage()], policies: rt.registry.list(), controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS, ...extensionControls()] });
  const evalRun = data((await rt.getDb().getAll('safety_eval_runs', 1, 0))[0]);   // newest first (L9)
  return policies.map(p => buildPolicyCard(p, {
    appeals: includeAppeals && appeals ? appealMetrics({ labels, appeals, policyId: p.policyId, nowMs: now, windowDays: 30 }) : null,
    appealsRestricted: !includeAppeals,
    fairnessAlerts: [...(fm?.alerts ?? []), ...(fa?.alerts ?? [])],
    coverage: matrix.subjects.find(s => s.kind === 'policy' && s.id === p.policyId)?.items ?? [],
    latestEval: evalRun ? { runId: evalRun.runId, finishedAt: evalRun.finishedAt, perPolicy: evalRun.configs?.full?.perPolicy?.[p.policyId] ?? null } : null
  }));
}
