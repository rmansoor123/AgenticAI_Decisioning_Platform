// backend/services/ato/simulator/benign.js
/** Benign seller traffic with false-positive bait (spec §5): daily logins at persona hours with the account's MFA,
 *  plausible travel (<= 700 km/h), new phones, forgotten passwords, habitual VPN, shared office IPs, weekly payouts,
 *  rare legitimate bank changes, session expiry. Every random draw happens before the window check, so the stream for a
 *  seller does not depend on the window.
 *
 *  Fix round 1 (label leakage): benign traffic also produces every value attackers emit — scripted API integrations
 *  (automation user agents, hosting IPs, channel 'api', occasional failed key logins), conference trips to any city
 *  (attacker hubs included), Tor use, mobile-channel logins, denied push prompts, and kill-chain bait from the seller's
 *  own known device: email and phone changes (phone sometimes through support), MFA re-enrolment on a new phone, and
 *  bank changes followed later in the session by a payout. All IPs come from the plan's shared allocator. */
import { CITIES, cityGeo, haversineKm } from '../../../agents/core/account-security/geo.js';
import { createRng } from './rng.js';
import { DAY, HOUR, MIN, emitLogin, bankFor, fingerprintFor, changedEmailFor, phoneFor, payoutAmount } from './plan-builder.js';

const MAX_BENIGN_KMH = 700;
const CONFERENCE_DAYS = Object.freeze([6, 5, 4]);   // days before the anchor's day: a three-day trip inside a week of history
const geoOf = (g) => cityGeo(g.country, g.city);

export function planBenign(b, { members, seed, idPrefix, fromMs, toMs, alloc }) {
  const anchorDay = Math.floor(toMs / DAY) * DAY;
  const conferenceDays = new Set(CONFERENCE_DAYS.map(d => anchorDay - d * DAY));
  for (const m of members) {
    const sellerId = m.seller.sellerId;
    const p = m.persona;
    const r = createRng(`benign:${seed}:${idPrefix}:${sellerId}`);
    const fingerprints = [...m.fingerprints];
    let lastLogin = null;
    let lastGeo = null;
    let newPhones = 0;
    let changes = 0;
    for (let day = Math.floor(fromMs / DAY) * DAY; day < toMs; day += DAY) {
      const conference = p.conference && conferenceDays.has(day) ? p.conference : null;
      const randomTrip = r.chance(p.travelProb);
      const tripCity = r.pick(CITIES.filter(c => c.country !== p.home.country));
      const travelling = Boolean(conference) || randomTrip;
      const away = conference ? { ...conference } : { country: tripCity.country, city: tripCity.name };
      const kinds = Array.from({ length: p.loginsPerDay }, (_, i) => ({ api: false, first: i === 0 }));
      if (p.integration) kinds.push({ api: true, first: false });
      // All draws first (window-independent stream), then the day's attempts are applied in ts order.
      const attempts = kinds.map((kind) => {
        const hour = kind.api ? r.int(0, 23) : r.pick(p.loginHours);
        const ts = day + hour * HOUR + r.int(0, 59) * MIN + r.int(0, 59) * 1000;
        const d = {
          typo: r.chance(0.05), reset: r.chance(0.005), newPhone: r.chance(0.01), mobile: r.chance(0.2), vpn: r.chance(0.7),
          office: r.chance(0.5), second: r.chance(0.2), bank: r.chance(0.01), mfaFail: r.chance(p.mfa === 'push' ? 0.06 : 0.02), amount: payoutAmount(r),
          last4: r.int(0, 9999), tor: r.chance(0.3), email: r.chance(0.01), phone: r.chance(0.012), viaSupport: r.chance(0.5),
          reenrol: r.chance(0.5), payoutAfter: r.int(20, 240), keyFail: r.chance(0.05), amount2: payoutAmount(r), mfaReenrol: r.chance(0.008),
          resetViaSupport: r.chance(0.3)
        };
        return { ...kind, ts, d };
      }).sort((a, b) => a.ts - b.ts);
      for (const attempt of attempts) {
        const { ts, d } = attempt;
        if (ts < fromMs || ts >= toMs || (lastLogin !== null && ts <= lastLogin)) continue;
        if (attempt.api && travelling) continue;   // integrations pause while the seller travels (keeps the travel chain human)
        const geo = attempt.api || !travelling ? { ...p.home } : away;
        if (lastGeo) {
          const kmh = haversineKm(geoOf(lastGeo), geoOf(geo)) / Math.max((ts - lastLogin) / HOUR, 1 / 60);
          if (kmh > MAX_BENIGN_KMH) continue;
        }
        if (attempt.api) {
          // A seller's own scripted integration: API key login from a hosting box, automation UA, no interactive MFA.
          const common = { sellerId, deviceFingerprint: fingerprintFor(b.runId, `${sellerId}:api`), ip: alloc.ip('hosting', `api:${sellerId}`), geo, userAgent: p.integration, channel: 'api' };
          if (d.keyFail) b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 30_000 });
          emitLogin(b, { ...common, mfa: 'none', ts });
          lastLogin = ts;
          lastGeo = geo;
          continue;
        }
        let idx = d.second && fingerprints.length > 1 ? 1 : 0;
        if (d.newPhone) {
          newPhones += 1;
          fingerprints.push(fingerprintFor(b.runId, `${sellerId}:n${newPhones}`));
          idx = fingerprints.length - 1;
        }
        const weekday = new Date(day).getUTCDay() % 6 !== 0;
        const ip = travelling
          ? (d.mobile ? m.mobileIp : alloc.ip('residential', `hotel:${sellerId}:${day}`))
          : p.torHabit && d.tor ? m.torIp
            : p.vpnHabit && d.vpn ? m.vpnIp
              : m.officeIp && weekday && d.office ? m.officeIp
                : d.mobile ? m.mobileIp : m.homeIp;
        const common = { sellerId, deviceFingerprint: fingerprints[idx], ip, geo, userAgent: p.userAgents[Math.min(idx, p.userAgents.length - 1)], channel: d.mobile ? 'mobile' : 'web' };
        if (d.reset) {
          const desk = d.resetViaSupport ? { sellerId, channel: 'support' } : common;   // locked out: reset through the support desk
          b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 6 * MIN });
          b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 5 * MIN });
          b.emit({ ...desk, type: 'PASSWORD_RESET_REQUESTED', outcome: 'success', ts: ts - 4 * MIN });
          b.emit({ ...desk, type: 'PASSWORD_RESET_COMPLETED', outcome: 'success', ts: ts - 2 * MIN });
        } else if (d.typo) {
          b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 40_000 });
        }
        // A push prompt the seller dismissed is recorded as denied, exactly as a fatigue prompt would be.
        const login = emitLogin(b, { ...common, mfa: p.mfa, ts, mfaFailures: d.mfaFail ? 1 : 0, mfaFailOutcome: p.mfa === 'push' ? 'denied' : 'failure' });
        const within = (dt) => ts + dt < toMs;
        if (attempt.first && new Date(day).getUTCDay() === p.payoutDow && within(5 * MIN)) {
          b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: d.amount, ts: ts + 5 * MIN });
        }
        if (p.mfa !== 'none' && ((d.newPhone && d.reenrol) || d.mfaReenrol) && within(2 * MIN)) {   // re-enrol the same method (new phone / authenticator reset)
          const desk = d.viaSupport ? { sellerId, channel: 'support' } : login.base;   // authenticator lost: support re-enrols it
          b.emit({ ...desk, type: 'MFA_RESET', outcome: 'success', change: { field: 'mfa', after: { method: p.mfa } }, ts: ts + 2 * MIN });
        }
        if (d.email && within(4 * MIN)) {
          changes += 1;
          b.emit({ ...login.base, type: 'EMAIL_CHANGED', outcome: 'success', change: { field: 'email', after: changedEmailFor(sellerId, `benign:${b.runId}:${sellerId}:${changes}`) }, ts: ts + 4 * MIN });
        }
        if (d.phone && within(6 * MIN)) {
          changes += 1;
          const after = phoneFor(`benign:${b.runId}:${sellerId}:${changes}`);
          const fields = d.viaSupport ? { sellerId, channel: 'support' } : login.base;   // support desk: no device, like a SIM-swap call
          b.emit({ ...fields, type: 'PHONE_CHANGED', outcome: 'success', change: { field: 'phone', after }, ts: ts + 6 * MIN });
        }
        if (d.bank && within(3 * MIN)) {
          changes += 1;
          b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: bankFor(b.runId, sellerId, `benign-${changes}`, d.last4) }, ts: ts + 3 * MIN });
          if (within(d.payoutAfter * MIN)) b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: d.amount2, ts: ts + d.payoutAfter * MIN });
        }
        if (within(8 * HOUR)) b.emit({ ...login.base, type: 'SESSION_EXPIRED', ts: ts + 8 * HOUR });
        lastLogin = ts;
        lastGeo = geo;
      }
    }
  }
}
