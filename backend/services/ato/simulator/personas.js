// backend/services/ato/simulator/personas.js
/** Simulator-private seller personas (spec §5). Derived from (worldSeed, sellerId), so a seller behaves the same in
 *  every run. Detection never sees them: baselines are learnt from the recorded history (R5). */
import { CITIES, citiesIn, cityGeo } from '../../../agents/core/account-security/geo.js';
import { createRng, hashInt } from './rng.js';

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
/** Credential-stuffing infrastructure slots: [network type, tool user agent]. Benign scripted integrations cover every
 *  slot (ensureDiversity), so a tool UA on a given network is a tendency, never a label. */
export const ATTACK_INFRA = Object.freeze([['hosting', ATTACK_USER_AGENTS[0]], ['hosting', ATTACK_USER_AGENTS[1]], ['vpn', ATTACK_USER_AGENTS[2]], ['tor', ATTACK_USER_AGENTS[3]]]);
/** Benign chores guaranteed by ensureDiversity (kill-chain bait, re-review M2). */
export const CHORES = Object.freeze(['email', 'phone', 'bank', 'mfa_switch']);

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
    payoutDow: r.int(0, 6),
    // Device / travel diversity (fix round 1): scripted API integrations use automation user agents (the same strings
    // attackers use), some sellers attend a conference abroad (attacker-hub cities included), a few browse via Tor.
    integration: r.chance(0.08) ? { userAgent: r.pick(ATTACK_USER_AGENTS), network: r.weighted([['hosting', 0.7], ['vpn', 0.2], ['tor', 0.1]]) } : null,
    conference: r.chance(0.1) ? (({ country, name }) => ({ country, city: name }))(r.pick(CITIES.filter(c => c.country !== home.country))) : null,
    torHabit: r.chance(0.03),
    chores: []
  };
}

/** Assigns `field` = value to the first persona (scanning from a hashed start) that `free` accepts, unless some persona
 *  already has it. Deterministic; mutates `out` (a private copy). */
function cover(out, field, value, key, free, same = (a, b) => a === b) {
  if (out.some(p => same(p[field], value))) return;
  const start = hashInt(`cover:${field}:${key}`) % out.length;
  for (let j = 0; j < out.length; j++) {
    const p = out[(start + j) % out.length];
    if (free(p)) { p[field] = value; return; }
  }
}

const sameIntegration = (a, b) => a?.userAgent === b.userAgent && a?.network === b.network;
const sameCity = (a, b) => a?.country === b.country && a?.city === b.city;

/** Coverage pass, part of the deterministic definition (like ensureMethodCoverage). Never mutates its input.
 *  Always: every CHORE (benign email / phone / bank+payout / MFA method switch) is assigned to some seller, so the
 *  kill-chain bait exists in any run (re-review M2; mfa_switch needs an MFA-enabled seller).
 *  With >= 8 accounts also: every stuffing infra slot (tool UA on hosting/vpn/tor) is some seller's integration, every
 *  attacker city is some seller's conference city, every browser UA is the first device of some conference-goer (their
 *  conference logins cover browser UA x residential/vpn x web in attacker cities), and at least one seller uses Tor.
 *  So city, UA, network and their combinations never identify an attacker on their own. */
export function ensureDiversity(personas) {
  const out = personas.map(p => ({ ...p, chores: [...(p.chores || [])], userAgents: [...p.userAgents] }));
  if (out.length === 0) return out;
  for (const chore of CHORES) {
    if (out.some(p => p.chores.includes(chore))) continue;
    const ok = (p) => chore !== 'mfa_switch' || p.mfa !== 'none';
    const start = hashInt(`chore:${chore}`) % out.length;
    for (let j = 0; j < out.length; j++) {
      const p = out[(start + j) % out.length];
      if (ok(p)) { p.chores.push(chore); break; }
    }
  }
  if (out.length < 8) return out;
  ATTACK_INFRA.forEach(([network, userAgent], j) => cover(out, 'integration', { userAgent, network }, j, p => p.integration == null, sameIntegration));
  ATTACKER_CITIES.forEach(([country, city]) => cover(out, 'conference', { country, city }, `${country}:${city}`,
    p => p.conference == null && p.home.country !== country, sameCity));
  const goers = out.filter(p => p.conference);
  for (const ua of USER_AGENTS) {
    if (goers.some(p => p.userAgents[0] === ua)) continue;
    const counts = goers.reduce((acc, p) => { acc[p.userAgents[0]] = (acc[p.userAgents[0]] || 0) + 1; return acc; }, {});
    const g = goers.find(p => counts[p.userAgents[0]] > 1);
    if (g) g.userAgents[0] = ua;
  }
  cover(out, 'torHabit', true, 'tor', p => !p.torHabit);
  return out;
}

/** With >= 4 accounts every MFA method appears at least once (so every campaign has an eligible target). Deterministic:
 *  the first account whose method is shared by another account is reassigned. Never mutates its input.
 *  With >= 8 accounts at least two use push (N2).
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
  // N2: benign re-enrolments can move an account off push over time; with >= 8 accounts keep two push accounts so the
  // MFA-fatigue campaign still finds one on push at the attack start.
  if (out.length >= 8 && out.filter(p => p.mfa === 'push').length < 2) {
    const counts = out.reduce((acc, p) => { acc[p.mfa] = (acc[p.mfa] || 0) + 1; return acc; }, {});
    const idx = out.findIndex(p => p.mfa !== 'push' && counts[p.mfa] > 1);
    if (idx >= 0) out[idx].mfa = 'push';
  }
  return out;
}
