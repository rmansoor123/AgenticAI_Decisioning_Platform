// Plan ATO-3 ruling 11 / R5: during watchUntil the effective band is boosted but capped at grey (benign high cannot rise);
// sensitive changes step up (>= grey); the boost never routes an event to the paid reviewer; shadow only changes records.
import { describe, it, expect, vi } from 'vitest';
import { WATCH_CONFIG, applyWatch, isWatched, validateWatchConfig } from '../watch.js';
import { AtoPrevention } from '../prevention.js';
import { ACTION_RULES } from '../decide.js';

const bands = { greyFrom: 31, highFrom: 80 };
const at = '2026-12-12T00:00:00.000Z';

describe('applyWatch', () => {
  it('not watched: unchanged, no version', () => {
    expect(applyWatch({ band: 'low', reasons: ['event_low'] }, { watched: false, type: 'LOGIN_SUCCESS', score: 25, bands })).toEqual({ band: 'low', reasons: ['event_low'], watchVersion: null });
  });
  it('boosts low to grey when score + boost reaches grey; never creates high from the boost', () => {
    expect(applyWatch({ band: 'low', reasons: [] }, { watched: true, type: 'LOGIN_SUCCESS', score: 20, bands })).toMatchObject({ band: 'grey', reasons: ['watch_active', 'watch_boost'], watchVersion: WATCH_CONFIG.version });
    expect(applyWatch({ band: 'low', reasons: [] }, { watched: true, type: 'LOGIN_SUCCESS', score: 10, bands }).band).toBe('low');
    expect(applyWatch({ band: 'grey', reasons: [] }, { watched: true, type: 'LOGIN_SUCCESS', score: 79, bands }).band).toBe('grey');   // 79 + 15 >= 80 but capped
    expect(applyWatch({ band: 'high', reasons: [] }, { watched: true, type: 'LOGIN_SUCCESS', score: 95, bands })).toMatchObject({ band: 'high', reasons: ['watch_active'] });
  });
  it('sensitive changes step up during the watch (at least grey); payouts are not a step-up type', () => {
    for (const type of WATCH_CONFIG.stepUpTypes) expect(applyWatch({ band: 'low', reasons: [] }, { watched: true, type, score: 0, bands }).band).toBe('grey');
    expect(applyWatch({ band: 'low', reasons: [] }, { watched: true, type: 'PAYOUT_REQUESTED', score: 0, bands }).band).toBe('low');
  });
  it('isWatched compares ISO strings; the config refuses a cap that would allow high', () => {
    expect(isWatched('2026-12-20T00:00:00.000Z', at)).toBe(true);
    expect(isWatched('2026-12-01T00:00:00.000Z', at)).toBe(false);
    expect(isWatched(null, at)).toBe(false);
    expect(() => validateWatchConfig({ ...WATCH_CONFIG, capBand: 'high' })).toThrow(/capBand/);
    expect(() => validateWatchConfig({ ...WATCH_CONFIG, stepUpTypes: ['NOPE'] })).toThrow(/stepUpTypes/);
    expect(Object.isFrozen(WATCH_CONFIG)).toBe(true);
  });
  it('a cap below grey is refused while step-up types exist (the step-up floor is grey)', () => {
    expect(() => validateWatchConfig({ ...WATCH_CONFIG, capBand: 'low' })).toThrow(/capBand/);
    expect(validateWatchConfig({ ...WATCH_CONFIG, capBand: 'low', stepUpTypes: [] }).capBand).toBe('low');
  });
  it('isWatched fails closed for missing or non-string ts or watchUntil', () => {
    const until = '2026-12-20T00:00:00.000Z';
    for (const bad of [undefined, null, 123, {}, '']) expect(isWatched(until, bad)).toBe(false);
    for (const bad of [undefined, 123, {}, '', Date.parse(until)]) expect(isWatched(bad, at)).toBe(false);
  });
});

describe('prevention with a watch', () => {
  const event = (over = {}) => ({ eventId: 'AEV-W1', type: 'EMAIL_CHANGED', sellerId: 'SLR-W1', sessionId: 'SES-W1', ts: at, score: { value: 5, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' }, ...over });
  const make = (reviewer = null) => {
    const executed = [];
    const p = new AtoPrevention({ tracker: { advance: async () => ({ stage: 'NONE', score: 0, band: 'low', reasons: [], startedAt: null }) }, executor: { execute: async (x) => { executed.push(x); return { ok: true }; }, status: () => ({}) }, rules: ACTION_RULES, reviewer, log: () => {} });
    return { p, executed };
  };
  it('a watched sensitive change fires the step-up rule with watch reasons and version; unwatched does not', async () => {
    const { p, executed } = make();
    await p.handle(event(), { raw: null, watchUntil: '2026-12-26T00:00:00.000Z' });
    expect(executed.map(x => x.rule.policyId)).toEqual(['TS-ATO-STEP-UP']);
    expect(executed[0].decision).toMatchObject({ effectiveBand: 'grey', watchVersion: WATCH_CONFIG.version, reasonCodes: expect.arrayContaining(['watch_active', 'watch_boost']) });
    const { p: p2, executed: e2 } = make();
    await p2.handle(event({ eventId: 'AEV-W2' }), { raw: null, watchUntil: null });
    expect(e2).toEqual([]);
  });
  it('the watch boost never sends an event to the paid reviewer', async () => {
    const reviewer = { enqueue: vi.fn() };
    const { p } = make(reviewer);
    await p.handle(event({ eventId: 'AEV-W3', type: 'LOGIN_SUCCESS', score: { value: 20, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' } }), { raw: null, watchUntil: '2026-12-26T00:00:00.000Z' });
    expect(reviewer.enqueue).not.toHaveBeenCalled();
  });
});
