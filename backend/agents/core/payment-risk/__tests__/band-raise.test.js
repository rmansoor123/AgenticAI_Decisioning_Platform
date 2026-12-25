import { describe, it, expect } from 'vitest';
import { applyModel, applyBoost, parseBoostHit, isBoostHit, MODEL_MAX_BAND, BLENDING_MODES, minBand } from '../band-raise.js';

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

const bands = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
const boost = { counterPoints: 15, capBand: 'grey', graphMinBand: 'grey' };
describe('applyBoost (plan P4 ruling 15)', () => {
  it('counter hits add 15 points capped at grey; graph hits lift to at least grey; nothing reaches high or lowers', () => {
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['counter:device_cards'], score: 20, bands, boost })).toEqual({ band: 'grey', reasons: ['campaign_boost', 'campaign_counter_device_cards'], boosted: true });
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['counter:device_cards'], score: 10, bands, boost })).toMatchObject({ band: 'low', boosted: false });
    expect(applyBoost({ band: 'grey', reasons: [] }, { hits: ['counter:ip_cards'], score: 58, bands, boost })).toMatchObject({ band: 'grey', boosted: false });
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['graph:shipping'], score: 0, bands, boost })).toMatchObject({ band: 'grey', reasons: ['campaign_boost', 'campaign_graph_shipping'] });
    expect(applyBoost({ band: 'high', reasons: [] }, { hits: ['graph:card'], score: 70, bands, boost }).band).toBe('high');
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: [], score: 29, bands, boost }).band).toBe('low');
  });
  it('a large counter jump is still capped at grey; no boost parameters, unknown or malformed hits boost nothing', () => {
    expect(applyBoost({ band: 'low', reasons: ['x'] }, { hits: ['counter:device_cards'], score: 29, bands, boost: { ...boost, counterPoints: 30 } })).toEqual({ band: 'grey', reasons: ['x', 'campaign_boost', 'campaign_counter_device_cards'], boosted: true });
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['graph:shipping'], score: 0, bands, boost: null })).toMatchObject({ band: 'low', boosted: false });
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['graph:SHIPPING', 'other:x', 'counter:'], score: 50, bands, boost })).toMatchObject({ band: 'low', boosted: false, reasons: [] });
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['counter:device_cards'], score: null, bands, boost })).toMatchObject({ band: 'low', boosted: false });
    expect(applyBoost({ band: 'critical', reasons: [] }, { hits: ['graph:card'], score: 95, bands, boost })).toMatchObject({ band: 'critical', boosted: false });
  });
  it('final review I1 (ruling 15): a member account of an ACTIVE campaign (graph:account) lifts to grey, capped at grey, raise-only', () => {
    expect(parseBoostHit('graph:account')).toEqual({ source: 'graph', code: 'account' });
    expect(isBoostHit('graph:account')).toBe(true);
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['graph:account'], score: 0, bands, boost })).toEqual({ band: 'grey', reasons: ['campaign_boost', 'campaign_graph_account'], boosted: true });
    // cap: account + infrastructure + a counter jump that would reach high still stops at grey
    expect(applyBoost({ band: 'grey', reasons: [] }, { hits: ['graph:account', 'graph:shipping', 'counter:device_cards'], score: 55, bands, boost })).toMatchObject({ band: 'grey', boosted: false });
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['graph:account', 'counter:device_cards'], score: 29, bands, boost: { ...boost, counterPoints: 30 } }).band).toBe('grey');
    // never lowers
    expect(applyBoost({ band: 'high', reasons: [] }, { hits: ['graph:account'], score: 70, bands, boost })).toMatchObject({ band: 'high', boosted: false });
    // codes only: an account key in a hit is not a hit
    expect(parseBoostHit('graph:pia_abcdefghabcdefghabcdefgh')).toBeNull();
    expect(parseBoostHit('graph:accounts')).toBeNull();
  });
});
