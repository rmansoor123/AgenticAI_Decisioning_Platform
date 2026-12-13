// backend/agents/core/account-security/recovery-machine.js
/**
 * Account recovery checklist (ATO spec §8; plan ATO-3 rulings 3, 4): a pure, domain-neutral state machine. The caller
 * (domain wiring) loads the case, asks planTransition whether an action may run now and whether it needs a second
 * reviewer, performs the effects, then saves the returned `to` step. Nothing here reads or writes storage.
 *   OPENED -freeze-> FROZEN -reverify-> REVERIFIED -reset-> RESET -rollback-> ROLLED_BACK -release-> RELEASED -unlock-> UNLOCKED
 *   close_false_positive (OPENED | FROZEN | REVERIFIED) -> CLOSED; abort (any non-terminal step) -> CLOSED.
 * Second reviewer: unlock always; rollback when the selection is sensitive; close_false_positive once the account is
 * frozen, or at OPENED when the caller reports a partial freeze as sensitive (closing the case; the account unlock is the
 * caller's effect). The second reviewer is any reviewer other than the case's first reviewer (normalised). A shared
 * admin credential is not an identity: callers pass only a resolved per-reviewer id as `actor`.
 */
import { normalizeReviewer } from '../safety/governance/reviewer-store.js';

export const RECOVERY_STEPS = Object.freeze(['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED', 'UNLOCKED', 'CLOSED']);
export const TERMINAL_STEPS = Object.freeze(['UNLOCKED', 'CLOSED']);
export const RECOVERY_OUTCOMES = Object.freeze(['recovered', 'false_positive', 'aborted']);
const LIVE_STEPS = Object.freeze(['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED']);
const action = (from, to, extra = {}) => Object.freeze({ from: Object.freeze([...from]), to, ...extra });
export const RECOVERY_ACTIONS = Object.freeze({
  freeze: action(['OPENED'], 'FROZEN'),
  reverify: action(['FROZEN'], 'REVERIFIED'),
  reset: action(['REVERIFIED'], 'RESET'),
  rollback: action(['RESET'], 'ROLLED_BACK', { secondReviewer: 'when_sensitive' }),
  release: action(['ROLLED_BACK'], 'RELEASED'),
  unlock: action(['RELEASED'], 'UNLOCKED', { secondReviewer: 'always', outcome: 'recovered' }),
  close_false_positive: action(['OPENED', 'FROZEN', 'REVERIFIED'], 'CLOSED', { secondReviewer: 'when_frozen', outcome: 'false_positive' }),
  abort: action(LIVE_STEPS, 'CLOSED', { outcome: 'aborted' })
});

export class RecoveryTransitionError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'RecoveryTransitionError';
    this.code = code;
    this.status = status;
  }
}

export const isTerminalStep = (step) => TERMINAL_STEPS.includes(step);
/** The case-queue status of a step: OPEN until freeze, IN_REVIEW while recovering, RESOLVED at a terminal step. */
export const caseStatusFor = (step) => (step === 'OPENED' ? 'OPEN' : isTerminalStep(step) ? 'RESOLVED' : 'IN_REVIEW');

export function needsSecondReviewer(name, { step, sensitive = false }) {
  const rule = Object.hasOwn(RECOVERY_ACTIONS, name) ? RECOVERY_ACTIONS[name].secondReviewer : undefined;
  if (rule === 'always') return true;
  if (rule === 'when_sensitive') return sensitive === true;
  if (rule === 'when_frozen') return step !== 'OPENED' || sensitive === true;   // sensitive at OPENED: the caller saw a partial freeze
  return false;
}

/** Validates one action against the current step and the reviewers; returns the transition or throws. */
export function planTransition({ step, action: name, actor, firstReviewer, sensitive = false }) {
  const def = Object.hasOwn(RECOVERY_ACTIONS, name) ? RECOVERY_ACTIONS[name] : undefined;
  if (!def) throw new RecoveryTransitionError('unknown_action', 400);
  const who = normalizeReviewer(actor);
  if (!who) throw new RecoveryTransitionError('reviewer_required', 401);
  if (!def.from.includes(step)) throw new RecoveryTransitionError('invalid_transition', 409);
  const second = needsSecondReviewer(name, { step, sensitive });
  if (second) {
    const first = normalizeReviewer(firstReviewer);
    if (!first) throw new RecoveryTransitionError('second_reviewer_unverifiable', 403);
    if (first === who) throw new RecoveryTransitionError('second_reviewer_required', 403);
  }
  return { action: name, from: step, to: def.to, outcome: def.outcome ?? null, secondReviewer: second, status: caseStatusFor(def.to) };
}
