import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../safety/__tests__/helpers/fake-query-db.js';
import { EventStore } from '../events.js';
import { SessionStore } from '../sessions.js';
import { DeviceStore } from '../devices.js';
import { IpReputationStore } from '../ip-reputation.js';
import { ChangeJournal } from '../journal.js';
import { AuthHistory } from '../history.js';
import { scoreAuthEvent } from '../score-event.js';
import { cityGeo } from '../geo.js';
import { featureParams, computeFeatures } from '../features.js';
import { scoreFeatures } from '../scorer.js';

const W = {
  version: 'h-weights', featuresVersion: 'ato-features-v1',
  weights: { device_new: 20, device_untrusted: 15, travel_kmh: 25, network_risk: 15, ip_abuse: 10, login_hour_deviation: 8, fail_velocity_account: 15, fail_velocity_ip: 15, fail_velocity_device: 10, mfa_method: 5, recent_sensitive_changes: 12, action_sensitivity: 10, session_mismatch: 25, external_restriction_7d: 8, campaign_infra: 0 },
  critical: [{ feature: 'travel_kmh', rawGte: 1000 }]
};
const iso = (ms) => new Date(ms).toISOString();
const T = Date.parse('2026-12-10T12:00:00.000Z');
const geo = (c, n) => { const x = cityGeo(c, n); return { country: c, city: n, lat: x.lat, lon: x.lon }; };

function setup() {
  const db = fakeQueryDb();
  const getDb = () => db;
  const events = new EventStore({ getDb });
  const sessions = new SessionStore({ getDb });
  const history = new AuthHistory({
    events, sessions, devices: new DeviceStore({ getDb }), journal: new ChangeJournal({ getDb }), ipReputation: new IpReputationStore({ getDb }),
    identityOf: async () => ({ mfa: { enabled: true, method: 'sms' } })
  });
  return { db, events, sessions, history };
}

describe('AuthHistory over the real stores', () => {
  it('loginHours returns the hours of the latest logins and bounds ts in the WHERE clause', async () => {
    const { db, events, history } = setup();
    for (let i = 0; i < 10; i++) await events.insert({ eventId: `E${i}`, accountId: 'A1', type: 'LOGIN_SUCCESS', ts: iso(T - (i + 1) * 3600e3) });
    await events.insert({ eventId: 'OLD', accountId: 'A1', type: 'LOGIN_SUCCESS', ts: iso(T - 200 * 86400e3) });   // beyond the 90-day lookback
    const hours = await history.loginHours('A1', iso(T), 30);
    expect(hours).toHaveLength(10);   // the 200-day-old login is outside the lookback
    const q = db.calls.filter(c => c.op === 'query').at(-1);
    expect(q.where).toMatch(/data->>'ts' >= \?/);
    expect(q.where).toMatch(/data->>'ts' < \?/);
  });

  it('previousSession bounds createdAt below and excludes the current session', async () => {
    const { db, sessions, history } = setup();
    await sessions.save({ sessionId: 'OLD', accountId: 'A1', createdAt: iso(T - 100 * 86400e3) });
    await sessions.save({ sessionId: 'S1', accountId: 'A1', createdAt: iso(T - 3 * 3600e3) });
    await sessions.save({ sessionId: 'S2', accountId: 'A1', createdAt: iso(T - 1 * 3600e3) });
    expect((await history.previousSession('A1', iso(T), 'S2')).sessionId).toBe('S1');
    expect(await history.previousSession('A1', iso(T - 40 * 86400e3))).toBeNull();   // only OLD is older, and it is outside the 30-day lookback
    expect(db.calls.filter(c => c.op === 'query').at(-1).where).toMatch(/data->>'createdAt' >= \?/);
  });

  it('scores an event end to end: impossible travel from a new device is high, failures count the event itself', async () => {
    const { events, sessions, history } = setup();
    await sessions.save({ sessionId: 'S1', accountId: 'A1', deviceId: 'D1', createdAt: iso(T - 3600e3), geo: geo('UK', 'London') });
    for (let i = 0; i < 4; i++) await events.insert({ eventId: `F${i}`, accountId: 'A1', ip: '198.19.0.9', deviceId: 'D9', type: 'LOGIN_FAILED', ts: iso(T - (i + 1) * 60e3) });
    const login = { type: 'LOGIN_SUCCESS', deviceId: 'D9', sessionId: 'N1', ip: '198.19.0.9', geo: geo('JP', 'Tokyo'), ts: iso(T) };
    const s = await scoreAuthEvent({ event: login, accountId: 'A1', history, weights: W });
    expect(s.band).toBe('high');
    expect(s.critical).toEqual(['travel_kmh']);
    const f = Object.fromEntries(s.factors.map(x => [x.feature, x]));
    expect(f.device_new.points).toBe(20);
    expect(f.fail_velocity_account.raw).toEqual({ m15: 4, h1: 4, h24: 4 });   // 4 prior failures, event is a LOGIN_SUCCESS so no +1

    const failed = await scoreAuthEvent({ event: { ...login, type: 'LOGIN_FAILED', eventId: 'X' }, accountId: 'A1', history, weights: W });
    expect(failed.factors.find(x => x.feature === 'fail_velocity_account').raw).toEqual({ m15: 5, h1: 5, h24: 5 });   // plus the event itself
    expect(failed.factors.find(x => x.feature === 'travel_kmh')).toBeUndefined();   // appliesTo LOGIN_SUCCESS only
  });

  it('onFeatures receives exactly the features the returned score was computed from (offline capture hook)', async () => {
    const { sessions, history } = setup();
    await sessions.save({ sessionId: 'S1', accountId: 'A1', deviceId: 'D1', createdAt: iso(T - 3600e3), geo: geo('UK', 'London') });
    const login = { type: 'LOGIN_SUCCESS', deviceId: 'D9', sessionId: 'N1', ip: '198.19.0.9', geo: geo('JP', 'Tokyo'), ts: iso(T) };
    const seen = [];
    const s = await scoreAuthEvent({ event: login, accountId: 'A1', history, weights: W, onFeatures: (f) => seen.push(f) });
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]).sort()).toEqual(['raw', 'signal']);
    expect(seen[0].raw).toBe(s.raw);
    expect(seen[0].signal.travel_kmh).toBeGreaterThan(0);
    const again = scoreFeatures(seen[0], W);
    expect({ value: s.value, band: s.band, factors: s.factors, critical: s.critical }).toEqual({ value: again.value, band: again.band, factors: again.factors, critical: again.critical });
    expect(seen[0].signal).toEqual(computeFeatures(login, await (await import('../context.js')).gatherInputs(login, history, { accountId: 'A1' })).signal);
  });

  it('gatherInputs looks up the previous session IP reputation: a VPN previous session makes travel null (ato-features-v2)', async () => {
    const { db, sessions, history } = setup();
    const reps = new IpReputationStore({ getDb: () => db });
    await reps.save({ ip: '203.0.113.7', networkType: 'vpn', abuseScore: 10 });
    await reps.save({ ip: '100.64.0.9', networkType: 'residential', abuseScore: 0 });
    await sessions.save({ sessionId: 'S1', accountId: 'A1', deviceId: 'D1', ip: '203.0.113.7', createdAt: iso(T - 3600e3), geo: geo('UK', 'London') });
    const login = { type: 'LOGIN_SUCCESS', deviceId: 'D9', sessionId: 'N1', ip: '100.64.0.9', geo: geo('JP', 'Tokyo'), ts: iso(T) };
    const { gatherInputs } = await import('../context.js');
    const inputs = await gatherInputs(login, history, { accountId: 'A1' });
    expect(inputs.previousIpRep).toMatchObject({ networkType: 'vpn' });
    expect(computeFeatures(login, inputs).raw.travel_kmh).toBeNull();
    await reps.save({ ip: '203.0.113.7', networkType: 'residential', abuseScore: 10 });
    expect(computeFeatures(login, await gatherInputs(login, history, { accountId: 'A1' })).raw.travel_kmh).toBeGreaterThan(1000);
  });

  it('lookback defaults come from features.json and constructor options override them', () => {
    const { history } = setup();
    expect(history.loginLookbackDays).toBe(featureParams('login_hour_deviation').lookbackDays);
    expect(history.sessionLookbackDays).toBe(featureParams('travel_kmh').lookbackDays);
    const h = new AuthHistory({ loginLookbackDays: 7, sessionLookbackDays: 2 });
    expect([h.loginLookbackDays, h.sessionLookbackDays]).toEqual([7, 2]);
  });

  it('a malformed previous session createdAt gives a finite score, never NaN', async () => {
    const { sessions, history } = setup();
    await sessions.save({ sessionId: 'S1', accountId: 'A1', createdAt: `${iso(T - 3600e3).slice(0, 11)}bad`, geo: geo('UK', 'London') });
    const s = await scoreAuthEvent({ event: { type: 'LOGIN_SUCCESS', deviceId: 'D9', sessionId: 'N1', ip: '198.19.0.9', geo: geo('JP', 'Tokyo'), ts: iso(T) }, accountId: 'A1', history, weights: W });
    expect(Number.isFinite(s.value)).toBe(true);
    expect(s.value).toBeGreaterThanOrEqual(0);
    expect(s.value).toBeLessThanOrEqual(100);
  });
});
