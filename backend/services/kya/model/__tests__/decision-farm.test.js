import { describe, it, expect } from 'vitest';
import { blendDecision } from '../decision.js';

const farm = { campaignId: 'KFM-AAAAAAAAAAAAAAAA', status: 'ACTIVE' };
describe('a farm in the decision (ruling R6)', () => {
  it('would turn allow into a step-up in shadow, and touches nothing else', () => {
    expect(blendDecision({ base: 'allow', farm })).toEqual({ action: 'allow', would: 'stepup', raised: false, reasons: ['kya_farm_would_raise'] });
    for (const base of ['stepup', 'review', 'refuse']) expect(blendDecision({ base, farm, mode: 'block' })).toEqual({ action: base, would: base, raised: false, reasons: [] });
    for (const none of [null, undefined, { status: 'CLOSED' }]) expect(blendDecision({ base: 'allow', farm: none })).toEqual({ action: 'allow', would: 'allow', raised: false, reasons: [] });
  });
});
