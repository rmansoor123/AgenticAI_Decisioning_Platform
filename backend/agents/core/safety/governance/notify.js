// backend/agents/core/safety/governance/notify.js
/**
 * notifyAudit(audit, event): the only call the mutation paths make (plan e ruling 5). Synchronous, never awaits,
 * never throws, returns undefined: the audited action's result, timing and errors stay exactly as before.
 */
export function notifyAudit(audit, event) {
  if (!audit || typeof audit.record !== 'function') return;
  try {
    const pending = audit.record(event);
    if (pending && typeof pending.then === 'function') pending.then(undefined, () => {});
  } catch { /* AuditLog.record never throws; a foreign audit object must not break the caller */ }
}
