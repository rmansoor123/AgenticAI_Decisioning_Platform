// Plan P3 Task 2 (rulings 3, 4): the dispute lifecycle as a pure machine; only the named actor may make a transition;
// deadlines on the dispute's own day length.
import { describe, it, expect } from 'vitest';
import { DISPUTE_STATES, TERMINAL_STATES, DISPUTE_TRANSITIONS, transition, isTerminal, deadlineStatus, instantPlusDays, validDayMs, validateReasonTable, REASON_CATEGORIES } from '../disputes.js';

describe('dispute state machine', () => {
  it('has the spec lifecycle plus the intake state', () => {
    expect(DISPUTE_STATES).toEqual(['received', 'opened', 'evidence_due', 'submitted', 'won', 'lost', 'accepted']);
    expect(TERMINAL_STATES).toEqual(['won', 'lost', 'accepted']);
    expect(Object.keys(DISPUTE_TRANSITIONS).sort()).toEqual(['accept', 'assemble', 'deadline_missed', 'decide_lost', 'decide_won', 'open', 'submit']);
  });
  it('allows exactly the documented moves', () => {
    expect(transition('received', 'open', { actor: 'system' })).toEqual({ ok: true, from: 'received', to: 'opened', action: 'open' });
    expect(transition('opened', 'assemble', { actor: 'system' }).to).toBe('evidence_due');
    expect(transition('evidence_due', 'submit', { actor: 'analyst' }).to).toBe('submitted');
    expect(transition('submitted', 'decide_won', { actor: 'system' }).to).toBe('won');
    expect(transition('submitted', 'decide_lost', { actor: 'system' }).to).toBe('lost');
    for (const s of ['opened', 'evidence_due']) {
      expect(transition(s, 'accept', { actor: 'analyst' }).to).toBe('accepted');
      expect(transition(s, 'deadline_missed', { actor: 'system' }).to).toBe('lost');
    }
  });
  it('submission and acceptance are analyst-only; system moves are never analyst moves', () => {
    expect(transition('evidence_due', 'submit', { actor: 'system' })).toEqual({ ok: false, code: 'actor_mismatch' });
    expect(transition('opened', 'accept', { actor: 'system' })).toEqual({ ok: false, code: 'actor_mismatch' });
    expect(transition('submitted', 'decide_won', { actor: 'analyst' })).toEqual({ ok: false, code: 'actor_mismatch' });
    expect(transition('evidence_due', 'submit', {})).toEqual({ ok: false, code: 'actor_mismatch' });
  });
  it('refuses moves out of terminal states, skipped steps and unknown actions', () => {
    for (const s of TERMINAL_STATES) {
      expect(isTerminal(s)).toBe(true);
      for (const [a, t] of Object.entries(DISPUTE_TRANSITIONS)) expect(transition(s, a, { actor: t.actor })).toEqual({ ok: false, code: 'invalid_transition' });
    }
    expect(transition('opened', 'submit', { actor: 'analyst' })).toEqual({ ok: false, code: 'invalid_transition' });
    expect(transition('submitted', 'accept', { actor: 'analyst' })).toEqual({ ok: false, code: 'invalid_transition' });
    expect(transition('submitted', 'deadline_missed', { actor: 'system' })).toEqual({ ok: false, code: 'invalid_transition' });
    expect(transition('opened', 'toString', { actor: 'system' })).toEqual({ ok: false, code: 'unknown_action' });
    expect(isTerminal('submitted')).toBe(false);
  });
});

describe('deadlines on the dispute day length', () => {
  const dueAt = '2026-12-20T12:20:00.000Z';
  const at = (iso) => Date.parse(iso);
  it('ok, near (escalateDays before due), missed (at or after due); none outside the deadline states', () => {
    const base = { dueAt, dayMs: 60000, escalateDays: 3, state: 'evidence_due' };
    expect(deadlineStatus({ ...base, nowMs: at('2026-12-20T12:00:00.000Z') })).toBe('ok');
    expect(deadlineStatus({ ...base, nowMs: at('2026-12-20T12:17:00.000Z') })).toBe('near');
    expect(deadlineStatus({ ...base, nowMs: at('2026-12-20T12:20:00.000Z') })).toBe('missed');
    expect(deadlineStatus({ ...base, state: 'opened', nowMs: at('2026-12-20T13:00:00.000Z') })).toBe('missed');
    for (const state of ['received', 'submitted', 'won', 'lost', 'accepted']) expect(deadlineStatus({ ...base, state, nowMs: at('2026-12-21T00:00:00.000Z') })).toBe('none');
    expect(deadlineStatus({ ...base, dueAt: 'tomorrow', nowMs: 0 })).toBe('invalid');
    expect(deadlineStatus({ ...base, dayMs: 5, nowMs: 0 })).toBe('invalid');
  });
  it('instantPlusDays adds simulated days in canonical ISO; bad inputs give null', () => {
    expect(instantPlusDays('2026-12-20T12:00:00.000Z', 5, 60000)).toBe('2026-12-20T12:05:00.000Z');
    expect(instantPlusDays('2026-12-20T12:00:00.000Z', 1, 86400000)).toBe('2026-12-21T12:00:00.000Z');
    expect(instantPlusDays('2026-02-31T00:00:00.000Z', 1, 60000)).toBeNull();
    expect(instantPlusDays('2026-12-20T12:00:00.000Z', -1, 60000)).toBeNull();
    expect(instantPlusDays('2026-12-20T12:00:00.000Z', 1, 99)).toBeNull();
    expect(validDayMs(100)).toBe(true);
    expect(validDayMs(86400001)).toBe(false);
    expect(validDayMs(60000.5)).toBe(false);
  });
});

describe('reason table validation', () => {
  const good = () => ({
    version: 'dispute-reasons-test', verified: false, escalateDays: 3, decisionDays: 5,
    responseDays: { fraud: 20, not_received: 30, not_as_described: 30, credit_not_processed: 30 },
    networks: { visa: { '10.4': 'fraud', '13.1': 'not_received', '13.3': 'not_as_described', '13.6': 'credit_not_processed' } }
  });
  it('accepts a complete table and freezes it', () => {
    const t = validateReasonTable(good(), { networks: ['visa'] });
    expect(Object.isFrozen(t.networks.visa)).toBe(true);
    expect(REASON_CATEGORIES).toEqual(['fraud', 'not_received', 'not_as_described', 'credit_not_processed']);
  });
  it.each([
    ['verified must stay false', (t) => { t.verified = true; }],
    ['missing response days', (t) => { delete t.responseDays.fraud; }],
    ['escalation not shorter than every window', (t) => { t.escalateDays = 20; }],
    ['unknown category', (t) => { t.networks.visa['10.5'] = 'chargeback'; }],
    ['a network without every category', (t) => { delete t.networks.visa['13.6']; }],
    ['an unknown network', (t) => { t.networks.discover = { ...t.networks.visa }; }],
    ['a missing listed network', (t) => { delete t.networks.visa; }],
    ['a malformed code', (t) => { t.networks.visa['10 4'] = 'fraud'; }]
  ])('refuses: %s', (_name, mutate) => {
    const t = good(); mutate(t);
    expect(() => validateReasonTable(t, { networks: ['visa'] })).toThrow(expect.objectContaining({ code: 'reason_table_invalid' }));
  });
});
