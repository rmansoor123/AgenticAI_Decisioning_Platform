// Decision rules (plan ATO-2 rulings 7, 14): declarative, pure. Controller ruling P0: the grey-zone agent may only RAISE a band.
import { describe, it, expect } from 'vitest';
import { ACTION_RULES, effectiveBandOf, firedRules, validateActionRules, reasonCode, loadActionRules } from '../decide.js';

const fire = (type, band, stage = 'NONE', hasSession = true) => firedRules(ACTION_RULES, { type, band, stage, hasSession }).map(r => r.action);

describe('effectiveBandOf', () => {
  it('is the max of the event band and the chain band', () => {
    expect(effectiveBandOf({ eventBand: 'low', chainBand: 'grey', chainStage: 'CASHOUT_SETUP' })).toEqual({ band: 'grey', reasons: ['event_low', 'chain_grey'] });
    expect(effectiveBandOf({ eventBand: 'high', chainBand: 'grey', chainStage: 'ACCESS' })).toEqual({ band: 'high', reasons: ['event_high'] });
  });
  it('agent verdicts are raise-only: BLOCK raises to high; ALLOW never lowers; CHALLENGE keeps', () => {
    expect(effectiveBandOf({ eventBand: 'grey', chainBand: 'low', chainStage: 'ACCESS', review: { status: 'done', verdict: 'BLOCK' } })).toEqual({ band: 'high', reasons: ['event_grey', 'agent_block'] });
    expect(effectiveBandOf({ eventBand: 'high', chainBand: 'low', chainStage: 'ACCESS', review: { status: 'done', verdict: 'BLOCK' } })).toEqual({ band: 'high', reasons: ['event_high', 'agent_block'] });
    // ALLOW on grey stays grey
    expect(effectiveBandOf({ eventBand: 'grey', chainBand: 'low', chainStage: 'ACCESS', review: { status: 'done', verdict: 'ALLOW' } })).toEqual({ band: 'grey', reasons: ['event_grey', 'agent_allow'] });
    // ALLOW on high stays high (whatever the chain stage)
    expect(effectiveBandOf({ eventBand: 'high', chainBand: 'low', chainStage: 'NONE', review: { status: 'done', verdict: 'ALLOW' } })).toEqual({ band: 'high', reasons: ['event_high', 'agent_allow'] });
    expect(effectiveBandOf({ eventBand: 'low', chainBand: 'high', chainStage: 'CASHOUT_SETUP', review: { status: 'done', verdict: 'ALLOW' } })).toEqual({ band: 'high', reasons: ['event_low', 'chain_high', 'agent_allow'] });
    expect(effectiveBandOf({ eventBand: 'low', chainBand: 'grey', chainStage: 'CASHOUT_SETUP', review: { status: 'done', verdict: 'ALLOW' } })).toEqual({ band: 'grey', reasons: ['event_low', 'chain_grey', 'agent_allow'] });
    expect(effectiveBandOf({ eventBand: 'grey', chainBand: 'low', chainStage: 'NONE', review: { status: 'done', verdict: 'CHALLENGE' } })).toEqual({ band: 'grey', reasons: ['event_grey', 'agent_challenge'] });
    expect(effectiveBandOf({ eventBand: 'grey', chainBand: 'low', chainStage: 'NONE', review: { status: 'skipped', reason: 'agent_error:ETIMEDOUT' } })).toEqual({ band: 'grey', reasons: ['event_grey', 'review_skipped_agent_error_etimedout'] });
  });
  it('no verdict can produce a band below the max of the event and chain bands', () => {
    const bands = ['low', 'grey', 'high'];
    const rank = { low: 0, grey: 1, high: 2 };
    for (const e of bands) for (const c of bands) for (const verdict of ['ALLOW', 'CHALLENGE', 'BLOCK', 'WEIRD']) {
      const { band } = effectiveBandOf({ eventBand: e, chainBand: c, chainStage: 'CASHOUT', review: { status: 'done', verdict } });
      expect(rank[band]).toBeGreaterThanOrEqual(Math.max(rank[e], rank[c]));
    }
  });
});

describe('firedRules (ato-actions-v1)', () => {
  it('grey: step-up on session events, hold on payouts; high: also revoke; lock needs high and cash-out setup', () => {
    expect(fire('LOGIN_SUCCESS', 'low')).toEqual([]);
    expect(fire('LOGIN_SUCCESS', 'grey')).toEqual(['STEP_UP']);
    expect(fire('LOGIN_SUCCESS', 'high')).toEqual(['STEP_UP', 'REVOKE_SESSION']);
    expect(fire('PAYOUT_REQUESTED', 'grey')).toEqual(['STEP_UP', 'PAYOUT_HOLD']);
    expect(fire('BANK_CHANGED', 'high', 'ACCESS')).toEqual(['STEP_UP', 'REVOKE_SESSION']);
    expect(fire('BANK_CHANGED', 'high', 'CASHOUT_SETUP')).toEqual(['STEP_UP', 'REVOKE_SESSION', 'LOCK']);
    expect(fire('PAYOUT_REQUESTED', 'high', 'CASHOUT')).toEqual(['STEP_UP', 'REVOKE_SESSION', 'PAYOUT_HOLD', 'LOCK']);
    expect(fire('PHONE_CHANGED', 'high', 'PERSISTENCE', false)).toEqual([]);   // support-channel change without a session
    expect(fire('LOGIN_FAILED', 'high')).toEqual([]);
  });
  it('validates the rules file against the pack', () => {
    expect(ACTION_RULES.version).toBe('ato-actions-v1');
    expect(() => validateActionRules({ ...ACTION_RULES, rules: [{ ...ACTION_RULES.rules[0], policyId: 'TS-OTHER' }] })).toThrow(expect.objectContaining({ code: 'action_rules_invalid' }));
    expect(() => validateActionRules({ ...ACTION_RULES, rules: [{ ...ACTION_RULES.rules[0], action: 'LOCK' }] })).toThrow(expect.objectContaining({ code: 'action_rules_invalid' }));
    expect(() => validateActionRules({ ...ACTION_RULES, rules: [{ ...ACTION_RULES.rules[0], minBand: 'red' }] })).toThrow(expect.objectContaining({ code: 'action_rules_invalid' }));
    expect(() => validateActionRules({ ...ACTION_RULES, rules: [{ ...ACTION_RULES.rules[0], types: ['NOT_A_TYPE'] }] })).toThrow(expect.objectContaining({ code: 'action_rules_invalid' }));
    expect(() => loadActionRules(new URL('./does-not-exist.json', import.meta.url))).toThrow(expect.objectContaining({ code: 'action_rules_parse' }));
  });
  it('reasonCode normalises to a safe code', () => {
    expect(reasonCode('agent_error:ETIMEDOUT')).toBe('agent_error_etimedout');
    expect(reasonCode('x'.repeat(80))).toHaveLength(60);
    expect(reasonCode('Weird Code!!')).toMatch(/^[a-z0-9_]{1,60}$/);
  });
});
