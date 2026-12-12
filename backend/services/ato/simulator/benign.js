// backend/services/ato/simulator/benign.js
/** Benign seller traffic with false-positive bait (spec §5): daily logins at persona hours with the account's MFA,
 *  plausible travel (<= 700 km/h), new phones, forgotten passwords, habitual VPN, shared office IPs, weekly payouts,
 *  rare legitimate bank changes, session expiry. Every random draw happens before the window check, so the stream for a
 *  seller does not depend on the window. */
import { CITIES, cityGeo, haversineKm } from '../../../agents/core/account-security/geo.js';
import { createRng, hashInt } from './rng.js';
import { ipFor } from './ip-pool.js';
import { ATTACKER_CITIES } from './personas.js';
import { DAY, HOUR, MIN, emitLogin, bankFor } from './plan-builder.js';

const MAX_BENIGN_KMH = 700;
const ATTACKER_KEYS = new Set(ATTACKER_CITIES.map(([c, n]) => `${c}:${n}`));
const TRAVEL_CITIES = CITIES.filter(c => !ATTACKER_KEYS.has(`${c.country}:${c.name}`));
const geoOf = (g) => cityGeo(g.country, g.city);

export function planBenign(b, { members, seed, idPrefix, fromMs, toMs }) {
  for (const m of members) {
    const sellerId = m.seller.sellerId;
    const p = m.persona;
    const r = createRng(`benign:${seed}:${idPrefix}:${sellerId}`);
    const fingerprints = [...m.fingerprints];
    let lastLogin = null;
    let lastGeo = null;
    let newPhones = 0;
    let banks = 0;
    for (let day = Math.floor(fromMs / DAY) * DAY; day < toMs; day += DAY) {
      const travelling = r.chance(p.travelProb);
      const travel = r.pick(TRAVEL_CITIES.filter(c => c.country !== p.home.country));
      for (let i = 0; i < p.loginsPerDay; i++) {
        const ts = day + r.pick(p.loginHours) * HOUR + r.int(0, 59) * MIN + r.int(0, 59) * 1000;
        const d = { typo: r.chance(0.05), reset: r.chance(0.005), newPhone: r.chance(0.01), mobile: r.chance(0.2), vpn: r.chance(0.7), office: r.chance(0.5), second: r.chance(0.2), bank: r.chance(0.003), mfaFail: r.chance(0.02), amount: r.int(100, 5000), last4: r.int(0, 9999) };
        if (ts < fromMs || ts >= toMs || (lastLogin !== null && ts <= lastLogin)) continue;
        const geo = travelling ? { country: travel.country, city: travel.name } : { ...p.home };
        if (lastGeo) {
          const kmh = haversineKm(geoOf(lastGeo), geoOf(geo)) / Math.max((ts - lastLogin) / HOUR, 1 / 60);
          if (kmh > MAX_BENIGN_KMH) continue;
        }
        let idx = d.second && fingerprints.length > 1 ? 1 : 0;
        if (d.newPhone) {
          newPhones += 1;
          fingerprints.push(`fp:${b.runId}:${sellerId}:n${newPhones}`);
          idx = fingerprints.length - 1;
        }
        const weekday = new Date(day).getUTCDay() % 6 !== 0;
        const ip = travelling
          ? (d.mobile ? m.mobileIp : ipFor('residential', 50000 + (hashInt(`hotel:${sellerId}:${day}`) % 9000)))
          : p.vpnHabit && d.vpn ? m.vpnIp
            : m.officeIp && weekday && d.office ? m.officeIp
              : d.mobile ? m.mobileIp : m.homeIp;
        const common = { sellerId, deviceFingerprint: fingerprints[idx], ip, geo, userAgent: p.userAgents[Math.min(idx, p.userAgents.length - 1)] };
        if (d.reset) {
          b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 6 * MIN });
          b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 5 * MIN });
          b.emit({ ...common, type: 'PASSWORD_RESET_REQUESTED', outcome: 'success', ts: ts - 4 * MIN });
          b.emit({ ...common, type: 'PASSWORD_RESET_COMPLETED', outcome: 'success', ts: ts - 2 * MIN });
        } else if (d.typo) {
          b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 40_000 });
        }
        const login = emitLogin(b, { ...common, mfa: p.mfa, ts, mfaFailures: d.mfaFail ? 1 : 0 });
        if (i === 0 && new Date(day).getUTCDay() === p.payoutDow && ts + 5 * MIN < toMs) {
          b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: d.amount, ts: ts + 5 * MIN });
        }
        if (d.bank && ts + 3 * MIN < toMs) {
          banks += 1;
          b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: bankFor(b.runId, sellerId, `benign-${banks}`, d.last4) }, ts: ts + 3 * MIN });
        }
        if (ts + 8 * HOUR < toMs) b.emit({ ...login.base, type: 'SESSION_EXPIRED', ts: ts + 8 * HOUR });
        lastLogin = ts;
        lastGeo = geo;
      }
    }
  }
}
