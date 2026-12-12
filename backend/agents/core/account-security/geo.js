// backend/agents/core/account-security/geo.js
/** Static city table (R6: no network geo lookups). Shared by the simulator and the travel-speed feature. Countries are
 *  ISO-3166 alpha-2 except 'UK', the code the platform's account data already uses for the United Kingdom. */
export const EARTH_RADIUS_KM = 6371.0088;

const C = (name, country, lat, lon) => Object.freeze({ name, country, lat, lon });
export const CITIES = Object.freeze([
  C('New York', 'US', 40.7128, -74.0060), C('Los Angeles', 'US', 34.0522, -118.2437), C('Chicago', 'US', 41.8781, -87.6298),
  C('Seattle', 'US', 47.6062, -122.3321), C('Ashburn', 'US', 39.0438, -77.4874),
  C('London', 'UK', 51.5074, -0.1278), C('Manchester', 'UK', 53.4808, -2.2426),
  C('Toronto', 'CA', 43.6532, -79.3832), C('Vancouver', 'CA', 49.2827, -123.1207),
  C('Berlin', 'DE', 52.5200, 13.4050), C('Frankfurt', 'DE', 50.1109, 8.6821), C('Munich', 'DE', 48.1351, 11.5820),
  C('Paris', 'FR', 48.8566, 2.3522), C('Lyon', 'FR', 45.7640, 4.8357),
  C('Tokyo', 'JP', 35.6762, 139.6503), C('Osaka', 'JP', 34.6937, 135.5023),
  C('Sydney', 'AU', -33.8688, 151.2093), C('Melbourne', 'AU', -37.8136, 144.9631),
  C('Mumbai', 'IN', 19.0760, 72.8777), C('Bengaluru', 'IN', 12.9716, 77.5946),
  C('Sao Paulo', 'BR', -23.5505, -46.6333), C('Rio de Janeiro', 'BR', -22.9068, -43.1729),
  C('Mexico City', 'MX', 19.4326, -99.1332), C('Guadalajara', 'MX', 20.6597, -103.3496),
  C('Amsterdam', 'NL', 52.3676, 4.9041), C('Singapore', 'SG', 1.3521, 103.8198), C('Hong Kong', 'HK', 22.3193, 114.1694),
  C('Johannesburg', 'ZA', -26.2041, 28.0473), C('Bucharest', 'RO', 44.4268, 26.1025)
]);

const BY_KEY = new Map(CITIES.map(c => [`${c.country}:${c.name}`, c]));
export const cityGeo = (country, name) => BY_KEY.get(`${country}:${name}`) || null;
export const citiesIn = (country) => CITIES.filter(c => c.country === country);

export function haversineKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(x)));
}
