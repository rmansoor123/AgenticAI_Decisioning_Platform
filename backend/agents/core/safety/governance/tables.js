// backend/agents/core/safety/governance/tables.js
/** Phase e tables (migration 021). Boot never fails without them (plan e ruling 2): callers disable the feature or answer 503. */
export const PHASE_E_TABLES = Object.freeze(['safety_audit_log', 'safety_appeals', 'safety_fairness_audits', 'safety_reviewers']);
const NAMES = new RegExp(`(${PHASE_E_TABLES.join('|')})`);

export function isMissingPhaseETable(err) {
  if (err?.code === '42P01') return true;
  const msg = String(err?.message || '');
  return NAMES.test(msg) && /(does not exist|no such table)/i.test(msg);
}
