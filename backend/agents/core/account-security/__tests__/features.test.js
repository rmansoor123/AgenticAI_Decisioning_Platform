import { describe, it, expect } from 'vitest';
import { FEATURES_VERSION, WEIGHTS_COMPATIBLE_FEATURES, FEATURE_DEFS, SCORED_TYPES, ramp, applyTransform, computeFeatures, appliesTo, featureParams, ROUNDING } from '../features.js';
import { haversineKm } from '../geo.js';
import { cityGeo } from '../geo.js';

const geo = (country, name) => { const c = cityGeo(country, name); return { country, city: name, lat: c.lat, lon: c.lon }; };
const zeroFails = { account: { m15: 0, h1: 0, h24: 0 }, ip: { m15: 0, h1: 0, h24: 0 }, device: { m15: 0, h1: 0, h24: 0 } };

describe('feature definition', () => {
  it('is versioned, has unique ids and declares only known transforms', () => {
    expect(FEATURES_VERSION).toBe('ato-features-v2');
    expect(WEIGHTS_COMPATIBLE_FEATURES).toEqual(['ato-features-v2', 'ato-features-v1']);   // v2 changed only when travel_kmh is null
    const ids = FEATURE_DEFS.map(f => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of FEATURE_DEFS) expect(['identity', 'ramp', 'lookup', 'max_ramp']).toContain(f.transform.kind);
    expect(SCORED_TYPES.has('LOGIN_SUCCESS')).toBe(true);
    expect(SCORED_TYPES.has('MFA_CHALLENGE_ISSUED')).toBe(false);
    expect(appliesTo(FEATURE_DEFS.find(f => f.id === 'travel_kmh'), 'BANK_CHANGED')).toBe(false);
  });
  it('transforms are exact', () => {
    expect(ramp(500, 500, 1000)).toBe(0);
    expect(ramp(750, 500, 1000)).toBe(0.5);
    expect(ramp(2000, 500, 1000)).toBe(1);
    expect(applyTransform({ kind: 'lookup', map: { a: 0.3 }, default: 0 }, 'b')).toBe(0);
    expect(applyTransform({ kind: 'lookup', map: { a: 0.3 }, default: null }, 'b')).toBeNull();
    expect(applyTransform({ kind: 'max_ramp', windows: { m15: [3, 10], h1: [5, 20] } }, { m15: 4, h1: 6 })).toBeCloseTo(1 / 7, 10);
    expect(applyTransform({ kind: 'ramp', from: 0, to: 1 }, null)).toBeNull();
  });
});

describe('computeFeatures', () => {
  it('LOGIN_SUCCESS from a new device at a hosting IP, impossible travel, odd hour', () => {
    const event = { type: 'LOGIN_SUCCESS', deviceId: 'D9', sessionId: 'S9', ip: '198.19.0.9', geo: geo('FR', 'Paris'), ts: '2026-12-10T03:15:00.000Z' };
    const inputs = {
      device: null, session: null, ipRep: { networkType: 'hosting', abuseScore: 70 }, identity: { mfa: { enabled: true, method: 'sms' } },
      previousSession: { sessionId: 'S1', geo: geo('UK', 'London'), createdAt: '2026-12-10T03:00:00.000Z' },
      loginHours: [9, 9, 10, 10, 11], changes72h: 0, external7d: 0, failCounts: zeroFails
    };
    const { raw, signal } = computeFeatures(event, inputs);
    expect(raw.device_new).toBe(1);
    expect(raw.device_untrusted).toBe(0);
    // ato-features-v2: the event is on a hosting IP, so travel is not measured (was 343.6 km / 0.25 h under v1)
    expect(raw.travel_kmh).toBeNull();
    expect(signal.travel_kmh).toBeNull();
    // the same login from a residential IP (previous session residential too) is impossible travel, as under v1
    const res = computeFeatures(event, { ...inputs, ipRep: { networkType: 'residential', abuseScore: 70 }, previousIpRep: { networkType: 'residential' } });
    expect(res.raw.travel_kmh).toBeCloseTo(343.6 * 4, -1);
    expect(res.signal.travel_kmh).toBe(1);
    expect(signal.network_risk).toBe(0.7);
    expect(signal.ip_abuse).toBe(0.5);
    expect(raw.login_hour_deviation).toBe(6);
    expect(signal.login_hour_deviation).toBe(1);
    expect(signal.fail_velocity_account).toBe(0);
    expect(signal.mfa_method).toBe(0.4);
    expect(signal.action_sensitivity).toBe(0);
    expect(signal.session_mismatch).toBeNull();      // not applicable to logins
    expect(signal.campaign_infra).toBeNull();        // reserved (ATO-4)
  });

  it('EMAIL_CHANGED in a session from a known but untrusted device', () => {
    const event = { type: 'EMAIL_CHANGED', deviceId: 'D1', sessionId: 'S1', ip: '100.64.0.1', geo: null, ts: '2026-12-10T10:00:00.000Z' };
    const inputs = {
      device: { deviceId: 'D1', firstSeen: '2026-12-10T09:00:00.000Z', loginCount: 1 }, session: { sessionId: 'S1', deviceId: 'D1', ip: '100.64.0.1' },
      ipRep: { networkType: 'residential', abuseScore: 10 }, identity: null, previousSession: null, loginHours: null, changes72h: 1, external7d: 0,
      failCounts: { account: null, ip: null, device: null }
    };
    const { raw, signal } = computeFeatures(event, inputs);
    expect(raw.device_new).toBe(0);
    expect(raw.device_untrusted).toBe(1);
    expect(signal.travel_kmh).toBeNull();
    expect(signal.recent_sensitive_changes).toBe(0.5);
    expect(signal.action_sensitivity).toBe(0.7);
    expect(raw.session_mismatch).toBe('none');
    expect(signal.mfa_method).toBeNull();
  });

  it('session mismatch, failure velocity and a too-short login baseline', () => {
    const base = { deviceId: 'DX', sessionId: 'S1', ip: '198.19.0.5', geo: null, ts: '2026-12-10T10:00:00.000Z' };
    const s = computeFeatures({ ...base, type: 'BANK_CHANGED' }, { session: { deviceId: 'D1', ip: '100.64.0.1' }, device: null, changes72h: 0, external7d: 0, failCounts: {} });
    expect(s.raw.session_mismatch).toBe('device');
    expect(computeFeatures({ ...base, deviceId: 'D1', type: 'BANK_CHANGED' }, { session: { deviceId: 'D1', ip: '100.64.0.1' }, changes72h: 0, external7d: 0, failCounts: {} }).raw.session_mismatch).toBe('ip');
    const f = computeFeatures({ ...base, type: 'LOGIN_FAILED' }, { loginHours: [1, 2, 3], failCounts: { account: { m15: 4, h1: 4, h24: 4 }, ip: null, device: null }, changes72h: 0, external7d: 0 });
    expect(f.signal.fail_velocity_account).toBeCloseTo(1 / 7, 10);
    expect(f.signal.fail_velocity_ip).toBeNull();
    expect(f.raw.login_hour_deviation).toBeNull();
  });
});

describe('feature edge cases (review fix round 1)', () => {
  const ev = (over) => ({ type: 'LOGIN_SUCCESS', deviceId: 'D1', sessionId: 'S9', ip: '1.1.1.1', geo: null, ts: '2026-12-10T12:00:00.000Z', ...over });
  const prev = (g, createdAt) => ({ previousSession: { geo: g, createdAt } });

  it('login hour wraps around midnight (23 vs baseline 1 -> 2)', () => {
    const { raw } = computeFeatures(ev({ ts: '2026-12-10T23:30:00.000Z' }), { loginHours: [1, 1, 1, 1, 1] });
    expect(raw.login_hour_deviation).toBe(2);
  });
  it('travel: zero time delta uses the 1/60 h floor; short hops are null; fast long hops are exact', () => {
    const ts = '2026-12-10T12:00:00.000Z';
    const lon = geo('UK', 'London'), par = geo('FR', 'Paris'), ber = geo('DE', 'Berlin');
    const d = (a, b) => haversineKm(a, b);
    const zero = computeFeatures(ev({ geo: par }), { previousSession: { geo: lon, createdAt: ts } }).raw.travel_kmh;
    expect(zero).toBeCloseTo(d(lon, par) * 60, 6);
    expect(d(lon, par)).toBeGreaterThan(100);
    const near = { country: 'UK', city: 'x', lat: lon.lat + 0.5, lon: lon.lon };   // ~55 km
    expect(d(lon, near)).toBeLessThan(100);
    expect(computeFeatures(ev({ geo: near }), prev(lon, '2026-12-10T11:57:00.000Z')).raw.travel_kmh).toBeNull();
    const fast = computeFeatures(ev({ geo: ber }), prev(lon, '2026-12-10T11:30:00.000Z')).raw.travel_kmh;
    expect(fast).toBeCloseTo(d(lon, ber) * 2, 6);
    expect(fast).toBeGreaterThan(1500);
  });
  it('travel is null when the event geo lacks lat/lon', () => {
    const lon = geo('UK', 'London');
    expect(computeFeatures(ev({ geo: { country: 'FR', city: 'Paris' } }), prev(lon, '2026-12-10T11:00:00.000Z')).raw.travel_kmh).toBeNull();
  });
  it('a non-finite raw value (unparseable createdAt) is missing, never propagated', () => {
    const r = computeFeatures(ev({ geo: geo('JP', 'Tokyo') }), prev(geo('UK', 'London'), '2026-12-10Tbad'));
    expect(r.raw.travel_kmh).toBeNull();
    expect(r.signal.travel_kmh).toBeNull();
  });
  it('device_new with firstSeen == ts is new; a missing loginCount counts as 0', () => {
    const ts = '2026-12-10T12:00:00.000Z';
    expect(computeFeatures(ev(), { device: { firstSeen: ts, loginCount: 9 } }).raw.device_new).toBe(1);
    expect(computeFeatures(ev(), { device: { firstSeen: '2026-12-09T00:00:00.000Z' } }).raw.device_untrusted).toBe(1);
  });
  it('session_mismatch is null when the event or the session has no deviceId', () => {
    const e = ev({ type: 'BANK_CHANGED', deviceId: undefined });
    expect(computeFeatures(e, { session: { deviceId: 'D1', ip: '1.1.1.1' } }).raw.session_mismatch).toBeNull();
    expect(computeFeatures(ev({ type: 'BANK_CHANGED' }), { session: { ip: '1.1.1.1' } }).raw.session_mismatch).toBeNull();
  });
  it('lookbacks and the travel minimum are declared in the definition', () => {
    expect(featureParams('login_hour_deviation').lookbackDays).toBe(90);
    expect(featureParams('travel_kmh')).toEqual({ lookbackDays: 30, minDistanceKm: 100, anonymisingNetworkTypes: ['vpn', 'tor', 'hosting'] });
    expect(ROUNDING).toBe('half_up');
  });
});

// Fix round 2 (controller ruling 1): impossible travel is not measured across anonymising / datacenter egress.
describe('travel_kmh across anonymising networks (ato-features-v2)', () => {
  const R = 6371.0088;
  const eq = (km) => ({ country: 'XX', city: 'eq', lat: 0, lon: (km / R) * (180 / Math.PI) });   // on the equator, haversine = R x dlon
  const login = { type: 'LOGIN_SUCCESS', deviceId: 'D1', sessionId: 'S2', ip: '100.64.0.2', geo: eq(900), ts: '2026-12-10T12:00:00.000Z' };
  const prevS = { sessionId: 'S1', ip: '100.64.0.1', geo: eq(0), createdAt: '2026-12-10T11:30:00.000Z' };
  const travel = (cur, prev) => computeFeatures(login, { previousSession: prevS, ipRep: cur && { networkType: cur }, previousIpRep: prev && { networkType: prev } }).raw.travel_kmh;

  it('residential -> residential, 900 km in 30 min -> 1800 km/h', () => {
    expect(travel('residential', 'residential')).toBeCloseTo(1800, 6);
  });
  it('vpn -> residential jump is null (the previous session egressed through a VPN)', () => {
    expect(travel('residential', 'vpn')).toBeNull();
  });
  it('null when either side is vpn, tor or hosting; mobile and unknown reputation still measure travel', () => {
    for (const t of ['vpn', 'tor', 'hosting']) {
      expect(travel(t, 'residential')).toBeNull();
      expect(travel('residential', t)).toBeNull();
    }
    expect(travel('mobile', 'residential')).toBeCloseTo(1800, 6);
    expect(travel(null, null)).toBeCloseTo(1800, 6);   // no reputation row: not known to be anonymising
    const s = computeFeatures(login, { previousSession: prevS, ipRep: { networkType: 'tor' }, previousIpRep: null }).signal;
    expect(s.travel_kmh).toBeNull();
    expect(s.network_risk).toBe(1);   // the network itself is still scored by network_risk
  });
});
