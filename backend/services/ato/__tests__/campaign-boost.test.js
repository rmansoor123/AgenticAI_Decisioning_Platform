// Plan ATO-4 ruling 15: a declarative, versioned boost for events touching campaign infrastructure: +15, capped at grey
// (never creates high), payout-account changes and payouts with a hit are at least grey; decision-time only (never the paid
// reviewer); in shadow only would-have records change; records carry kinds, never keys.
import { describe, it, expect, vi } from 'vitest';
import { applyCampaign } from '../campaigns/boost.js';
import { applyWatch } from '../watch.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { AtoPrevention } from '../prevention.js';
import { ACTION_RULES } from '../decide.js';

const bands = { greyFrom: 31, highFrom: 80 };
describe('applyCampaign', () => {
  it('no hit: unchanged and unversioned', () => {
    expect(applyCampaign({ band: 'low', reasons: ['event_low'] }, { hits: [], type: 'LOGIN_SUCCESS', score: 25, bands })).toEqual({ band: 'low', reasons: ['event_low'], campaignVersion: null, campaignHits: [] });
  });
  it('boosts low to grey when score + 15 reaches grey; capped at grey; never high', () => {
    expect(applyCampaign({ band: 'low', reasons: [] }, { hits: ['device'], type: 'LOGIN_SUCCESS', score: 20, bands })).toMatchObject({ band: 'grey', reasons: ['campaign_infra_device', 'campaign_boost'], campaignVersion: 'ato-campaign-v1', campaignHits: ['device'] });
    expect(applyCampaign({ band: 'low', reasons: [] }, { hits: ['ip'], type: 'LOGIN_SUCCESS', score: 10, bands }).band).toBe('low');
    expect(applyCampaign({ band: 'grey', reasons: [] }, { hits: ['ip'], type: 'LOGIN_SUCCESS', score: 79, bands }).band).toBe('grey');
    expect(applyCampaign({ band: 'high', reasons: [] }, { hits: ['ip'], type: 'LOGIN_SUCCESS', score: 90, bands })).toMatchObject({ band: 'high', reasons: ['campaign_infra_ip'] });
  });
  it('a payout-account change or payout with a hit is at least grey; report-only and unknown kinds are ignored', () => {
    for (const type of CAMPAIGN_CONFIG.boost.raiseTypes) expect(applyCampaign({ band: 'low', reasons: [] }, { hits: ['bank'], type, score: 0, bands }).band).toBe('grey');
    expect(applyCampaign({ band: 'low', reasons: [] }, { hits: ['asn', 'email'], type: 'PAYOUT_REQUESTED', score: 0, bands })).toMatchObject({ band: 'low', campaignHits: [] });
  });
  it('watch then boost never exceeds grey for any score and type (amendment: boost + watch cap)', () => {
    const watchConfig = undefined;
    for (const type of ['LOGIN_SUCCESS', 'BANK_CHANGED', 'PAYOUT_REQUESTED']) for (const score of [0, 15, 30, 31, 60, 79]) {
      const w = applyWatch({ band: 'low', reasons: [] }, { watched: true, type, score, bands, ...(watchConfig ? { config: watchConfig } : {}) });
      const c = applyCampaign(w, { hits: ['ip', 'device', 'bank'], type, score, bands });
      expect(['low', 'grey'], `${type}/${score}`).toContain(c.band);
    }
  });
});

describe('prevention with campaign hits', () => {
  const event = (over = {}) => ({ eventId: 'AEV-B1', type: 'PAYOUT_REQUESTED', sellerId: 'SLR-B1', sessionId: 'SES-B1', amount: 400, ts: '2026-12-12T10:00:00.000Z', score: { value: 5, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' }, ...over });
  const make = (reviewer = null) => {
    const executed = [];
    const decided = [];
    const p = new AtoPrevention({ tracker: { advance: async () => ({ stage: 'NONE', score: 0, band: 'low', reasons: [], startedAt: null }) }, executor: { execute: async (x) => { executed.push(x); return { ok: true }; }, status: () => ({}), modeOf: () => ({ mode: 'shadow' }) }, rules: ACTION_RULES, reviewer, log: () => {}, onDecision: (_e, d) => decided.push(d) });
    return { p, executed, decided };
  };
  it('a hit on a payout fires the grey rules with campaign reasons and version; no hit fires nothing', async () => {
    const { p, executed, decided } = make();
    await p.handle(event(), { raw: null, watchUntil: null, campaign: { hits: ['bank'], status: 'ok' } });
    expect(executed.map(x => x.rule.policyId).sort()).toEqual(['TS-ATO-PAYOUT-HOLD', 'TS-ATO-STEP-UP']);
    expect(executed[0].decision).toMatchObject({ effectiveBand: 'grey', campaignVersion: 'ato-campaign-v1', campaignHits: ['bank'], reasonCodes: expect.arrayContaining(['campaign_infra_bank', 'campaign_boost']) });
    expect(JSON.stringify(executed[0].decision)).not.toMatch(/bank:[0-9a-f]{24}/);
    expect(decided[0]).toMatchObject({ band: 'grey', campaignHits: ['bank'] });
    const quiet = make();
    await quiet.p.handle(event({ eventId: 'AEV-B2' }), { raw: null, watchUntil: null });
    expect(quiet.executed).toEqual([]);
  });
  it('the boost never routes an event to the paid reviewer', async () => {
    const reviewer = { enqueue: vi.fn() };
    const { p } = make(reviewer);
    await p.handle(event({ eventId: 'AEV-B3', type: 'LOGIN_SUCCESS', score: { value: 20, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' } }), { raw: null, watchUntil: null, campaign: { hits: ['device'], status: 'ok' } });
    expect(reviewer.enqueue).not.toHaveBeenCalled();
  });
});
