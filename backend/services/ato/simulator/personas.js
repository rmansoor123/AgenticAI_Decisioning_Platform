// backend/services/ato/simulator/personas.js
/** Simulator-private seller personas (spec §5). Derived from (worldSeed, sellerId), so a seller behaves the same in
 *  every run. Detection never sees them: baselines are learnt from the recorded history (R5). */
import { citiesIn, cityGeo } from '../../../agents/core/account-security/geo.js';
import { createRng } from './rng.js';

export const MFA_CHOICES = Object.freeze([['none', 0.2], ['totp', 0.35], ['sms', 0.25], ['push', 0.2]]);
export const USER_AGENTS = Object.freeze([
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'
]);
export const ATTACK_USER_AGENTS = Object.freeze(['python-requests/2.32.3', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0', 'curl/8.5.0', 'okhttp/4.12.0']);
export const ATTACKER_CITIES = Object.freeze([['NL', 'Amsterdam'], ['SG', 'Singapore'], ['US', 'Ashburn'], ['DE', 'Frankfurt'], ['RO', 'Bucharest'], ['HK', 'Hong Kong'], ['ZA', 'Johannesburg']]);

export function personaFor(seller, worldSeed) {
  const r = createRng(`persona:${worldSeed}:${seller.sellerId}`);
  const home = r.pick(citiesIn(seller.country)) || cityGeo('US', 'New York');
  const start = r.int(6, 18);
  const deviceCount = r.int(1, 3);
  return {
    sellerId: seller.sellerId,
    home: { country: home.country, city: home.name },
    deviceCount,
    userAgents: Array.from({ length: deviceCount }, () => r.pick(USER_AGENTS)),
    loginHours: [start, start + 1, start + 2 + r.int(0, 2)].map(h => h % 24),
    loginsPerDay: r.int(1, 3),
    travelProb: r.pick([0.02, 0.05, 0.1]),
    vpnHabit: r.chance(0.15),
    office: r.chance(0.2) ? `office-${r.int(1, 3)}` : null,
    mfa: r.weighted(MFA_CHOICES),
    payoutDow: r.int(0, 6)
  };
}

/** With >= 4 accounts every MFA method appears at least once (so every campaign has an eligible target). Deterministic:
 *  the first account whose method is shared by another account is reassigned. Never mutates its input.
 *  F10: this pass is part of the plan's deterministic definition — it depends only on the (sorted) personas, which
 *  depend only on (worldSeed, sellerId), so the same seed/anchor/sellers/window/campaigns give an identical plan. */
export function ensureMethodCoverage(personas) {
  const out = personas.map(p => ({ ...p }));
  if (out.length < 4) return out;
  for (const method of MFA_CHOICES.map(([m]) => m)) {
    if (out.some(p => p.mfa === method)) continue;
    const counts = out.reduce((acc, p) => { acc[p.mfa] = (acc[p.mfa] || 0) + 1; return acc; }, {});
    const idx = out.findIndex(p => counts[p.mfa] > 1);
    if (idx >= 0) out[idx].mfa = method;
  }
  return out;
}
