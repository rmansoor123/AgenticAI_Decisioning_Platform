// backend/services/ml-platform/governance/__tests__/lifecycle.test.js
import { describe, it, expect } from 'vitest';
import { VALID_TRANSITIONS, canTransition, applyStatusTransition, InvalidTransitionError } from '../lifecycle.js';

describe('ML model lifecycle (shared by the governance route and the classifier registry)', () => {
  it('keeps the governance transition table', () => {
    expect(VALID_TRANSITIONS).toEqual({
      TRAINING: ['SHADOW', 'RETIRED'],
      SHADOW: ['CANARY', 'RETIRED', 'TRAINING'],
      CANARY: ['PRODUCTION', 'SHADOW', 'RETIRED'],
      PRODUCTION: ['RETIRED', 'SHADOW'],
      RETIRED: ['TRAINING']
    });
    expect(Object.isFrozen(VALID_TRANSITIONS) && Object.isFrozen(VALID_TRANSITIONS.TRAINING)).toBe(true);
    expect(canTransition('CANARY', 'PRODUCTION')).toBe(true);
    expect(canTransition('SHADOW', 'PRODUCTION')).toBe(false);
    expect(canTransition('UNKNOWN', 'TRAINING')).toBe(false);
    expect(canTransition('TRAINING', undefined)).toBe(false);
    expect(canTransition('constructor', 'TRAINING')).toBe(false);
  });

  it('applies a transition: status, appended history, patch, deployedAt only on PRODUCTION; input untouched', () => {
    const current = { modelId: 'M', status: 'CANARY', metrics: { f1Score: 0.7 }, statusHistory: [{ from: 'SHADOW', to: 'CANARY' }] };
    const next = applyStatusTransition(current, { status: 'PRODUCTION', reason: 'go', approvedBy: 'alice', timestamp: 'T', patch: { promotion: { promote: true } } });
    expect(next).toEqual({
      modelId: 'M', status: 'PRODUCTION', metrics: { f1Score: 0.7 }, promotion: { promote: true }, deployedAt: 'T',
      statusHistory: [{ from: 'SHADOW', to: 'CANARY' }, { from: 'CANARY', to: 'PRODUCTION', reason: 'go', approvedBy: 'alice', timestamp: 'T' }]
    });
    expect(current.status).toBe('CANARY');
    expect(current.statusHistory).toHaveLength(1);
    const shadow = applyStatusTransition({ status: 'TRAINING' }, { status: 'SHADOW', timestamp: 'T2' });
    expect(shadow.deployedAt).toBeUndefined();
    expect(shadow.statusHistory).toEqual([{ from: 'TRAINING', to: 'SHADOW', reason: undefined, approvedBy: undefined, timestamp: 'T2' }]);
  });

  it('a patch cannot override status, history or deployedAt', () => {
    const next = applyStatusTransition({ status: 'TRAINING' }, { status: 'SHADOW', timestamp: 'T', patch: { status: 'PRODUCTION', statusHistory: [], deployedAt: 'X' } });
    expect(next.status).toBe('SHADOW');
    expect(next.statusHistory).toHaveLength(1);
    expect(next.deployedAt).toBeUndefined();
  });

  it('defaults the timestamp to now and throws InvalidTransitionError on a disallowed move', () => {
    expect(applyStatusTransition({ status: 'TRAINING' }, { status: 'RETIRED' }).statusHistory[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    let err;
    try { applyStatusTransition({ status: 'SHADOW' }, { status: 'PRODUCTION' }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(InvalidTransitionError);
    expect(err).toMatchObject({ message: 'Invalid transition from SHADOW to PRODUCTION', from: 'SHADOW', to: 'PRODUCTION' });
  });
});
