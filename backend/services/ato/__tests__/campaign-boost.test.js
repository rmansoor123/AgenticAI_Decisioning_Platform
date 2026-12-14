// Plan ATO-4 ruling 15: a declarative, versioned boost for events touching campaign infrastructure: +15, capped at grey
// (never creates high), payout-account changes and payouts with a hit are at least grey; decision-time only (never the paid
// reviewer); in shadow only would-have records change; records carry kinds, never keys.
import { describe, it, expect, vi } from 'vitest';
import { applyCampaign } from '../campaigns/boost.js';
import { applyWatch } from '../watch.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { AtoPrevention } from '../prevention.js';
import { ACTION_RULES } from '../decide.js';
import { ActionExecutor } from '../executor.js';
import { PayoutHoldStore } from '../payout-holds.js';
import { StepUpStore, StepUpService } from '../../../agents/core/account-security/step-up.js';
import { SessionStore } from '../../../agents/core/account-security/sessions.js';
import { IdentityStore } from '../identity-store.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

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

describe('boosted decisions through the real ActionExecutor', () => {
  const TS = '2026-12-12T10:00:00.000Z';
  const ev = () => ({ eventId: 'AEV-X1', type: 'PAYOUT_REQUESTED', sellerId: 'SLR-X1', sessionId: 'SES-X1', amount: 400, ts: TS, runId: 'SIM-X', simulated: true, score: { value: 5, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' } });
  async function run({ mode, controls }) {
    const db = fakeQueryDb();
    const sessions = new SessionStore({ getDb: () => db, accountField: 'sellerId' });
    const identities = new IdentityStore({ getDb: () => db });
    await identities.provision({ sellerId: 'SLR-X1', email: 'x1@example.test', phone: '+1-555-0100', mfa: { enabled: true, method: 'push', enrolledAt: TS }, bank: { token: 'btok_x1', last4: '1111' }, state: 'ACTIVE', runId: 'SIM-X', simulated: true });
    await sessions.save({ sessionId: 'SES-X1', sellerId: 'SLR-X1', status: 'ACTIVE', createdAt: TS, lastSeenAt: TS, ip: '198.19.0.7', userAgent: 'UA', runId: 'SIM-X', simulated: true });
    const registry = { get: (id) => ({ policyId: id, mode, version: 1 }) };
    const executor = new ActionExecutor({ getDb: () => db, getRegistry: () => registry, getAudit: () => ({ record: () => {} }), getControls: controls, sessions, identities,
      stepUp: new StepUpService({ challenges: new StepUpStore({ getDb: () => db, accountField: 'sellerId' }), sessions }), holds: new PayoutHoldStore({ getDb: () => db }), clock: () => Date.parse(TS) + 5000, log: () => {} });
    const p = new AtoPrevention({ tracker: { advance: async () => ({ stage: 'NONE', score: 0, band: 'low', reasons: [], startedAt: null }) }, executor, rules: ACTION_RULES, log: () => {} });
    await p.handle(ev(), { raw: null, watchUntil: null, campaign: { hits: ['bank'], status: 'ok' } });
    return (await db.getAll('ato_actions', 100, 0)).map(r => r.data);
  }
  it('shadow: the boosted decision writes would_have records carrying campaign kinds, nothing applied', async () => {
    const recs = await run({ mode: 'shadow', controls: () => ({ isKillSwitchOn: () => false }) });
    expect(recs.map(r => r.action).sort()).toEqual(['PAYOUT_HOLD', 'STEP_UP']);
    expect(recs.every(r => r.outcome === 'would_have' && r.campaignVersion === 'ato-campaign-v1' && r.campaignHits.join() === 'bank')).toBe(true);
    expect(JSON.stringify(recs)).not.toMatch(/bank:[0-9a-f]{24}/);
  });
  it('block mode applies; the kill switch on or unreadable controls force would_have', async () => {
    const applied = await run({ mode: 'block', controls: () => ({ isKillSwitchOn: () => false }) });
    expect(applied.some(r => r.outcome === 'applied')).toBe(true);
    for (const controls of [() => ({ isKillSwitchOn: () => true }), () => null, () => ({ isKillSwitchOn: () => { throw new Error('x'); } })]) {
      const recs = await run({ mode: 'block', controls });
      expect(recs.length).toBeGreaterThan(0);
      expect(recs.every(r => r.outcome === 'would_have')).toBe(true);
    }
  });
});
