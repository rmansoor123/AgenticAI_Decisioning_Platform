// Plan ATO-3 rulings 3, 4: guarded recovery transitions and the second-reviewer rule, pure and domain-neutral.
import { describe, it, expect } from 'vitest';
import { RECOVERY_STEPS, RECOVERY_ACTIONS, RECOVERY_OUTCOMES, planTransition, needsSecondReviewer, caseStatusFor, isTerminalStep, RecoveryTransitionError } from '../recovery-machine.js';

const run = (step, action, extra = {}) => planTransition({ step, action, actor: 'bob', firstReviewer: 'alice', ...extra });
const code = (fn) => { try { fn(); return null; } catch (e) { expect(e).toBeInstanceOf(RecoveryTransitionError); return [e.code, e.status]; } };

describe('recovery state machine', () => {
  it('walks the spec checklist in order: freeze -> reverify -> reset -> rollback -> release -> unlock', () => {
    let step = 'OPENED';
    const seen = [];
    for (const action of ['freeze', 'reverify', 'reset', 'rollback', 'release', 'unlock']) {
      const t = run(step, action);
      seen.push([t.from, t.to, t.status]);
      step = t.to;
    }
    expect(seen).toEqual([
      ['OPENED', 'FROZEN', 'IN_REVIEW'], ['FROZEN', 'REVERIFIED', 'IN_REVIEW'], ['REVERIFIED', 'RESET', 'IN_REVIEW'],
      ['RESET', 'ROLLED_BACK', 'IN_REVIEW'], ['ROLLED_BACK', 'RELEASED', 'IN_REVIEW'], ['RELEASED', 'UNLOCKED', 'RESOLVED']
    ]);
    expect(run('RELEASED', 'unlock').outcome).toBe('recovered');
  });

  it('refuses to skip, repeat or reverse a step, and anything after a terminal step', () => {
    expect(code(() => run('OPENED', 'reset'))).toEqual(['invalid_transition', 409]);         // skip
    expect(code(() => run('ROLLED_BACK', 'rollback'))).toEqual(['invalid_transition', 409]); // repeat (double rollback)
    expect(code(() => run('RESET', 'reverify'))).toEqual(['invalid_transition', 409]);       // reverse
    for (const terminal of ['UNLOCKED', 'CLOSED']) for (const a of Object.keys(RECOVERY_ACTIONS)) expect(code(() => run(terminal, a))).toEqual(['invalid_transition', 409]);
  });

  it('unlock always needs a second reviewer distinct from the first (normalised)', () => {
    expect(code(() => planTransition({ step: 'RELEASED', action: 'unlock', actor: 'alice', firstReviewer: 'alice' }))).toEqual(['second_reviewer_required', 403]);
    expect(code(() => planTransition({ step: 'RELEASED', action: 'unlock', actor: ' ALICE ', firstReviewer: 'alice' }))).toEqual(['second_reviewer_required', 403]);
    expect(run('RELEASED', 'unlock').secondReviewer).toBe(true);
  });

  it('rollback needs a second reviewer only when the selection is sensitive (a bank entry)', () => {
    expect(planTransition({ step: 'RESET', action: 'rollback', actor: 'alice', firstReviewer: 'alice', sensitive: false }).secondReviewer).toBe(false);
    expect(code(() => planTransition({ step: 'RESET', action: 'rollback', actor: 'alice', firstReviewer: 'alice', sensitive: true }))).toEqual(['second_reviewer_required', 403]);
    expect(run('RESET', 'rollback', { sensitive: true }).secondReviewer).toBe(true);
  });

  it('a false-positive close needs a second reviewer once the account is frozen; abort never does', () => {
    expect(planTransition({ step: 'OPENED', action: 'close_false_positive', actor: 'alice', firstReviewer: 'alice' })).toMatchObject({ to: 'CLOSED', outcome: 'false_positive', secondReviewer: false });
    expect(code(() => planTransition({ step: 'FROZEN', action: 'close_false_positive', actor: 'alice', firstReviewer: 'alice' }))).toEqual(['second_reviewer_required', 403]);
    expect(code(() => run('RESET', 'close_false_positive'))).toEqual(['invalid_transition', 409]);
    for (const s of ['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED']) expect(planTransition({ step: s, action: 'abort', actor: 'alice', firstReviewer: 'alice' })).toMatchObject({ to: 'CLOSED', outcome: 'aborted', secondReviewer: false });
  });

  it('no actor -> reviewer_required (the admin token is not an identity); no first reviewer -> fails closed', () => {
    expect(code(() => planTransition({ step: 'OPENED', action: 'freeze', actor: null, firstReviewer: 'alice' }))).toEqual(['reviewer_required', 401]);
    expect(code(() => planTransition({ step: 'OPENED', action: 'freeze', actor: '   ', firstReviewer: 'alice' }))).toEqual(['reviewer_required', 401]);
    expect(code(() => planTransition({ step: 'RELEASED', action: 'unlock', actor: 'bob', firstReviewer: null }))).toEqual(['second_reviewer_unverifiable', 403]);
    expect(code(() => run('OPENED', 'delete_everything'))).toEqual(['unknown_action', 400]);
  });

  it('exports frozen definitions and status helpers', () => {
    expect(RECOVERY_STEPS).toEqual(['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED', 'UNLOCKED', 'CLOSED']);
    expect(RECOVERY_OUTCOMES).toEqual(['recovered', 'false_positive', 'aborted']);
    expect(Object.isFrozen(RECOVERY_ACTIONS) && Object.isFrozen(RECOVERY_ACTIONS.unlock) && Object.isFrozen(RECOVERY_ACTIONS.unlock.from)).toBe(true);
    expect([caseStatusFor('OPENED'), caseStatusFor('FROZEN'), caseStatusFor('CLOSED')]).toEqual(['OPEN', 'IN_REVIEW', 'RESOLVED']);
    expect(isTerminalStep('UNLOCKED') && !isTerminalStep('RELEASED')).toBe(true);
    expect(needsSecondReviewer('freeze', { step: 'OPENED' })).toBe(false);
  });

  it('treats prototype property names as unknown actions, not crashes', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(code(() => run('OPENED', name))).toEqual(['unknown_action', 400]);
      expect(needsSecondReviewer(name, { step: 'FROZEN' })).toBe(false);
    }
  });

  it('allows the first reviewer to perform an action that needs no second reviewer', () => {
    expect(planTransition({ step: 'OPENED', action: 'freeze', actor: 'alice', firstReviewer: 'alice' })).toMatchObject({ to: 'FROZEN', secondReviewer: false });
  });

  it('needsSecondReviewer for close_false_positive depends on whether the account is frozen yet', () => {
    expect(needsSecondReviewer('close_false_positive', { step: 'OPENED' })).toBe(false);
    for (const s of ['FROZEN', 'REVERIFIED']) expect(needsSecondReviewer('close_false_positive', { step: s })).toBe(true);
  });

  it('final fix Minor 1: at OPENED a caller-reported partial freeze (sensitive) also needs a second reviewer', () => {
    expect(needsSecondReviewer('close_false_positive', { step: 'OPENED', sensitive: true })).toBe(true);
    expect(code(() => planTransition({ step: 'OPENED', action: 'close_false_positive', actor: 'alice', firstReviewer: 'alice', sensitive: true }))).toEqual(['second_reviewer_required', 403]);
    expect(needsSecondReviewer('abort', { step: 'OPENED', sensitive: true })).toBe(false);
  });
});
