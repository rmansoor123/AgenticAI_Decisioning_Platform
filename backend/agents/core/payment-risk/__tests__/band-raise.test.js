import { describe, it, expect } from 'vitest';
import { applyModel, MODEL_MAX_BAND, BLENDING_MODES, minBand } from '../band-raise.js';

const m = (band, status = 'ok') => ({ version: 'pay-risk-v1', value: 90, band, status, reason: null });
describe('applyModel (plan P4 ruling 8)', () => {
  it('shadow / draft / retired / unknown never change the band; a would-raise is a code', () => {
    for (const mode of ['shadow', 'draft', 'retired', 'mystery', null]) {
      expect(applyModel({ band: 'low', reasons: [] }, { model: m('high'), mode })).toEqual({ band: 'low', reasons: ['model_would_raise'], wouldRaise: true, raised: false });
    }
  });
  it('flag / escalate / block raise, at most to high, never lower, never critical', () => {
    for (const mode of BLENDING_MODES) {
      expect(applyModel({ band: 'low', reasons: [] }, { model: m('high'), mode })).toMatchObject({ band: 'high', raised: true, reasons: ['model_raise'] });
      expect(applyModel({ band: 'high', reasons: [] }, { model: m('grey'), mode })).toMatchObject({ band: 'high', raised: false, wouldRaise: false, reasons: [] });
      expect(applyModel({ band: 'critical', reasons: [] }, { model: m('high'), mode })).toMatchObject({ band: 'critical', raised: false });
      expect(applyModel({ band: 'grey', reasons: [] }, { model: { ...m('critical') }, mode }).band).toBe('high');
    }
    expect(MODEL_MAX_BAND).toBe('high');
    expect(minBand('critical', 'high')).toBe('high');
  });
  it('an unavailable / malformed model result changes nothing', () => {
    expect(applyModel({ band: 'low', reasons: ['x'] }, { model: m(null, 'unavailable'), mode: 'block' })).toEqual({ band: 'low', reasons: ['x'], wouldRaise: false, raised: false });
    expect(applyModel({ band: 'low', reasons: [] }, { model: { band: 'purple', status: 'ok' }, mode: 'block' }).band).toBe('low');
    expect(applyModel({ band: 'low', reasons: [] }, { model: null, mode: 'block' }).band).toBe('low');
  });
});
