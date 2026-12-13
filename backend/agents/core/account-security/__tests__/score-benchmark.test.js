// R5: deterministic per-event scoring, p95 < 50 ms over a stubbed store (2,000 scored events, 50 accounts, ~30 days of history).
import { describe, it, expect } from 'vitest';
import { MemoryHistory } from './helpers/memory-history.js';
import { scoreAuthEvent } from '../score-event.js';
import { DEFAULT_BANDS } from '../scorer.js';
import { percentiles } from '../stats.js';
import { cityGeo } from '../geo.js';

const W = {
  version: 'bench-weights', featuresVersion: 'ato-features-v1',
  weights: { device_new: 20, device_untrusted: 15, travel_kmh: 25, network_risk: 15, ip_abuse: 10, login_hour_deviation: 8, fail_velocity_account: 15, fail_velocity_ip: 15, fail_velocity_device: 10, mfa_method: 5, recent_sensitive_changes: 12, action_sensitivity: 10, session_mismatch: 25, external_restriction_7d: 8, campaign_infra: 0 },
  critical: [{ feature: 'travel_kmh', rawGte: 1000 }, { feature: 'session_mismatch', rawEq: 'device' }]
};
const L = cityGeo('UK', 'London'), T = cityGeo('JP', 'Tokyo');
const g = (c) => ({ country: c.country, city: c.name, lat: c.lat, lon: c.lon });
const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.parse('2026-11-10T00:00:00.000Z');

function world() {
  const events = [], sessions = [], devices = [];
  for (let a = 0; a < 50; a++) {
    devices.push({ deviceId: `D${a}`, accountId: `A${a}`, firstSeen: iso(T0), loginCount: 30 });
    for (let d = 0; d < 30; d++) {
      const ts = iso(T0 + d * 86400e3 + (9 + (a % 3)) * 3600e3);
      events.push({ accountId: `A${a}`, type: 'LOGIN_SUCCESS', deviceId: `D${a}`, ip: `100.64.0.${a}`, ts });
      sessions.push({ sessionId: `S${a}-${d}`, accountId: `A${a}`, deviceId: `D${a}`, ip: `100.64.0.${a}`, geo: g(L), createdAt: ts });
    }
  }
  return new MemoryHistory({ events, sessions, devices, ipRep: { '198.19.0.1': { networkType: 'residential', abuseScore: 70 } }   /* ato-features-v2: a hosting IP no longer measures travel */, identities: Object.fromEntries(Array.from({ length: 50 }, (_, a) => [`A${a}`, { mfa: { enabled: a % 2 === 0, method: 'sms' } }])) });
}

describe('scoreAuthEvent benchmark (stubbed store)', () => {
  it('scores 2,000 events with p95 < 50 ms, deterministically, across all bands', async () => {
    const history = world();
    const times = []; const bands = new Set(); const first = []; const second = [];
    for (let i = 0; i < 2000; i++) {
      const a = i % 50; const attack = i % 10 === 0;
      const ts = iso(T0 + 29 * 86400e3 + 12 * 3600e3 + i * 1000);   // 1-3.5 h after each account's last London session
      const event = attack
        ? { type: 'LOGIN_SUCCESS', deviceId: `X${i}`, sessionId: `N${i}`, ip: '198.19.0.1', geo: g(T), ts }
        : { type: i % 7 === 0 ? 'BANK_CHANGED' : 'LOGIN_SUCCESS', deviceId: `D${a}`, sessionId: `S${a}-29`, ip: `100.64.0.${a}`, geo: g(L), ts };
      const s = await scoreAuthEvent({ event, accountId: `A${a}`, history, weights: W, bands: DEFAULT_BANDS });
      times.push(s.computedMs); bands.add(s.band); first.push(s.value);
      second.push((await scoreAuthEvent({ event, accountId: `A${a}`, history, weights: W, bands: DEFAULT_BANDS })).value);
      expect(s).toMatchObject({ weightsVersion: 'bench-weights', featuresVersion: 'ato-features-v2', bands: DEFAULT_BANDS });
    }
    const p = percentiles(times);
    console.log(`[ato-benchmark] scoreAuthEvent p50 ${p.p50} ms, p95 ${p.p95} ms over ${p.samples} events`);
    expect(p.samples).toBe(2000);
    expect(p.p95).toBeLessThan(50);
    expect(second).toEqual(first);                       // deterministic
    expect([...bands].sort()).toEqual(['high', 'low']);  // attacks (impossible travel) are high, routine logins low
  });

  it('percentiles uses nearest rank', () => {
    expect(percentiles([])).toEqual({ p50: null, p95: null, samples: 0 });
    expect(percentiles(Array.from({ length: 20 }, (_, i) => i + 1))).toEqual({ p50: 10, p95: 19, samples: 20 });
  });
});
