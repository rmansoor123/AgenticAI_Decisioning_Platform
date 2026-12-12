import { describe, it, expect } from 'vitest';
import { CITIES, cityGeo, citiesIn, haversineKm, EARTH_RADIUS_KM } from '../geo.js';

describe('geo (R6: static table, no network)', () => {
  it('haversine matches known great-circle distances (R = 6371.0088 km)', () => {
    const L = cityGeo('UK', 'London'), P = cityGeo('FR', 'Paris'), N = cityGeo('US', 'New York'), A = cityGeo('US', 'Los Angeles');
    expect(EARTH_RADIUS_KM).toBe(6371.0088);
    expect(haversineKm(L, P)).toBeCloseTo(343.6, 0);
    expect(haversineKm(N, A)).toBeCloseTo(3935.8, 0);
    expect(haversineKm(cityGeo('AU', 'Sydney'), cityGeo('JP', 'Tokyo'))).toBeCloseTo(7825.8, 0);
    expect(haversineKm(L, L)).toBe(0);
    expect(haversineKm(L, P)).toBeCloseTo(haversineKm(P, L), 9);
  });
  it('covers every seed seller country and has unique, valid entries', () => {
    for (const c of ['US', 'UK', 'CA', 'DE', 'FR', 'JP', 'AU', 'IN', 'BR', 'MX']) expect(citiesIn(c).length).toBeGreaterThanOrEqual(2);
    const keys = CITIES.map(c => `${c.country}:${c.name}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const c of CITIES) { expect(c.lat).toBeGreaterThanOrEqual(-90); expect(c.lat).toBeLessThanOrEqual(90); expect(c.lon).toBeGreaterThanOrEqual(-180); expect(c.lon).toBeLessThanOrEqual(180); expect(c.country).toMatch(/^[A-Z]{2}$/); }
    expect(Object.isFrozen(CITIES)).toBe(true);
  });
  it('cityGeo is exact-match only', () => {
    expect(cityGeo('UK', 'london')).toBeNull();
    expect(cityGeo('XX', 'London')).toBeNull();
  });
});
