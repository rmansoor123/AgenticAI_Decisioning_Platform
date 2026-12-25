// plan K3 Task 6 (rulings R6, S4): the whole blend, and which mode it is given.
import { describe, it, expect } from 'vitest';
import { blendDecision, modelPolicyMode } from '../decision.js';
import { DECISION_ACTIONS, DECISION_REASONS } from '../../behaviour/constants.js';
import { ENFORCING_MODES } from '../../../../agents/core/safety/constants.js';
import { KYA_MODEL_POLICY_ID } from '../../policies/kya-pack.js';

const MODELS = { none: null, low: { status: 'ok', score: 0.1, band: 'low' }, grey: { status: 'ok', score: 0.9, band: 'grey' }, unavailable: { status: 'unavailable', score: null, band: null } };
const FARMS = { none: null, ACTIVE: { status: 'ACTIVE' }, CLOSED: { status: 'CLOSED' } };
const MODES = [...ENFORCING_MODES, 'draft', 'retired', 'nonsense', undefined, null];

describe('blendDecision', () => {
  const cases = DECISION_ACTIONS.flatMap(base => Object.keys(MODELS).flatMap(model => Object.keys(FARMS).flatMap(farm => MODES.map(mode => ({ base, model, farm, mode })))));
  it('covers 4 actions, 4 model answers, 3 farms and every mode', () => expect(cases).toHaveLength(4 * 4 * 3 * MODES.length));
  it('turns allow into a step-up and changes nothing else; never lowers; shadow only says what it would do', () => {
    for (const c of cases) {
      const r = blendDecision({ base: c.base, model: MODELS[c.model], farm: FARMS[c.farm], mode: c.mode });
      const signals = [...(c.farm === 'ACTIVE' ? ['farm'] : []), ...(c.model === 'grey' ? ['model'] : [])];
      const raises = c.base === 'allow' && signals.length > 0;
      const live = ['flag', 'escalate', 'block'].includes(c.mode);
      expect(r, JSON.stringify(c)).toEqual({
        action: raises && live ? 'stepup' : c.base, would: raises ? 'stepup' : c.base, raised: raises && live,
        reasons: raises ? signals.map(s => `kya_${s}_${live ? 'raise' : 'would_raise'}`) : []
      });
      expect(r.reasons.every(x => DECISION_REASONS.includes(x))).toBe(true);
      expect(DECISION_ACTIONS.indexOf(r.action)).toBeGreaterThanOrEqual(DECISION_ACTIONS.indexOf(c.base));
    }
  });
  it('an unavailable answer that still carries a band raises nothing', () =>
    expect(blendDecision({ base: 'allow', model: { status: 'unavailable', band: 'grey' }, mode: 'block' }).would).toBe('allow'));
});

describe('modelPolicyMode', () => {
  const safety = (mode, { kill = false } = {}) => ({ registry: { get: (id) => (id === KYA_MODEL_POLICY_ID ? { mode } : null) }, controls: { isKillSwitchOn: () => kill } });
  it('is the stored mode when it is one that blends', () => { for (const m of ['flag', 'escalate', 'block']) expect(modelPolicyMode(safety(m))).toBe(m); });
  it('is shadow for every other mode, the kill switch, and whatever cannot be read', () => {
    const boom = () => { throw new Error('x'); };
    for (const s of [safety('shadow'), safety('draft'), safety('retired'), safety('nonsense'), safety(undefined), safety('block', { kill: true }), null, undefined, {}, { registry: { get: () => null } },
      { registry: { get: boom }, controls: { isKillSwitchOn: () => false } }, { ...safety('block'), controls: { isKillSwitchOn: boom } }, { ...safety('block'), controls: null }, { get registry() { return boom(); } }]) expect(modelPolicyMode(s)).toBe('shadow');
  });
});
