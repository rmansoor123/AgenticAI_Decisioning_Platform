// backend/services/ml-platform/governance/lifecycle.js
/**
 * The ML model lifecycle, shared by the governance route (PATCH /models/:modelId/status) and every registry that
 * moves ml_models records (e.g. the safety classifier registry). Pure: no DB, no clock beyond the default
 * timestamp. Path to production: TRAINING -> SHADOW -> CANARY -> PRODUCTION; RETIRED is reachable from every
 * live state and only leaves to TRAINING.
 */
export const VALID_TRANSITIONS = Object.freeze({
  TRAINING: Object.freeze(['SHADOW', 'RETIRED']),
  SHADOW: Object.freeze(['CANARY', 'RETIRED', 'TRAINING']),
  CANARY: Object.freeze(['PRODUCTION', 'SHADOW', 'RETIRED']),
  PRODUCTION: Object.freeze(['RETIRED', 'SHADOW']),
  RETIRED: Object.freeze(['TRAINING'])
});

export class InvalidTransitionError extends Error {
  constructor(from, to) {
    super(`Invalid transition from ${from} to ${to}`);
    this.name = 'InvalidTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from, to) {
  return Object.hasOwn(VALID_TRANSITIONS, from) && VALID_TRANSITIONS[from].includes(to);
}

/**
 * Returns the next model record: `patch` merged in, `status` set, one statusHistory entry appended and, on
 * PRODUCTION, deployedAt stamped. The input record is not modified. Throws InvalidTransitionError when the
 * transition table does not allow the move.
 */
export function applyStatusTransition(current, { status, reason, approvedBy, timestamp = new Date().toISOString(), patch = {} }) {
  if (!canTransition(current.status, status)) throw new InvalidTransitionError(current.status, status);
  const { status: _s, statusHistory: _h, deployedAt: _d, ...fields } = patch;
  const next = {
    ...current,
    ...fields,
    status,
    statusHistory: [...(current.statusHistory || []), { from: current.status, to: status, reason, approvedBy, timestamp }]
  };
  if (status === 'PRODUCTION') next.deployedAt = timestamp;
  return next;
}
