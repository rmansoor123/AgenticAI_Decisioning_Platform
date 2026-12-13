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
 *  bank changes followed later in the session by a payout. All IPs come from the plan's shared allocator.
 *
 *  Fix round 2 (joint values): integrations run from hosting, VPN or Tor exits and log in from rotating datacenter hubs
 *  (outside the human travel chain); VPN/Tor users keep their exit while travelling; conference-goers log in from the
 *  hub through the hotel's residential line (day anchor-5) and through their VPN exit (day anchor-4) on the web with
 *  their first device; persona chores (ensureDiversity) guarantee an email, phone (support desk), bank + later payout
 *  and MFA method switch from anchor-3 on; some re-enrolments switch method, and later prompts use the new method. */
import { CITIES, cityGeo, haversineKm } from '../../../agents/core/account-security/geo.js';
import { createRng, hashInt } from './rng.js';
import { ATTACKER_CITIES } from './personas.js';
import { DAY, HOUR, MIN, emitLogin, bankFor, fingerprintFor, changedEmailFor, phoneFor, payoutAmount } from './plan-builder.js';

const MAX_BENIGN_KMH = 700;
const CONFERENCE_DAYS = Object.freeze([6, 5, 4]);   // days before the anchor's day: a three-day trip inside a week of history
const CONFERENCE_MODE = Object.freeze({ 5: 'hotel', 4: 'vpn' });   // forced line per conference day (both always reachable at <= 700 km/h)
const CHORES_FROM_DAYS = 3;                          // chores run at the first human login from anchor-3 days on
const HOSTING_HUBS = ATTACKER_CITIES;                // datacenter hubs: where servers, exits and attackers' boxes sit
const geoOf = (g) => cityGeo(g.country, g.city);
const otherMethod = (m) => (m === 'totp' ? 'push' : 'totp');

/** Returns { mfaTimeline }: per seller, the MFA method in force over time ([{ ts, method }], first entry at -Infinity),
 *  so campaign code can prompt with (and target by) the method the account has at the attack (re-review N2). */
export function planBenign(b, { members, seed, idPrefix, fromMs, toMs, alloc }) {
  const mfaTimeline = new Map();
  const anchorDay = Math.floor(toMs / DAY) * DAY;
  const conferenceDays = new Set(CONFERENCE_DAYS.map(d => anchorDay - d * DAY));
  const choresFrom = anchorDay - CHORES_FROM_DAYS * DAY;
  for (const m of members) {
    const sellerId = m.seller.sellerId;
    const p = m.persona;
    const r = createRng(`benign:${seed}:${idPrefix}:${sellerId}`);
    const fingerprints = [...m.fingerprints];
    const pending = new Set(p.chores || []);
    const hubOffset = hashInt(`hub:${sellerId}`);
    let mfa = p.mfa;                                   // the account's current method (a switch changes later prompts)
    const timeline = [{ ts: -Infinity, method: p.mfa }];
    mfaTimeline.set(sellerId, timeline);
    let lastLogin = null;
    let lastGeo = null;
    let newPhones = 0;
    let changes = 0;
    let homeMobile = false;                            // has the seller logged in on cellular at home yet?
    for (let day = Math.floor(fromMs / DAY) * DAY; day < toMs; day += DAY) {
      const conference = p.conference && conferenceDays.has(day) ? p.conference : null;
      const mode = conference ? CONFERENCE_MODE[Math.round((anchorDay - day) / DAY)] ?? null : null;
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
          resetViaSupport: r.chance(0.3), switchMethod: r.chance(0.3)
        };
        return { ...kind, ts, d };
      }).sort((a, b) => a.ts - b.ts);
      for (const attempt of attempts) {
        const { ts, d } = attempt;
        if (ts < fromMs || ts >= toMs) continue;
        if (attempt.api) {
          // The seller's scripted integration: API-key login from its server (hosting box, or a VPN/Tor exit) in a
          // rotating datacenter hub, automation UA, no interactive MFA. Server logins are not part of human travel.
          const integ = p.integration;
          const ip = integ.network === 'hosting' ? alloc.ip('hosting', `api:${sellerId}`) : integ.network === 'vpn' ? m.vpnIp : m.torIp;
          const [country, city] = HOSTING_HUBS[(Math.round(day / DAY) + hubOffset) % HOSTING_HUBS.length];
          const common = { sellerId, deviceFingerprint: fingerprintFor(b.runId, `${sellerId}:api`), ip, geo: { country, city }, userAgent: integ.userAgent, channel: 'api' };
          if (d.keyFail) b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 30_000 });
          emitLogin(b, { ...common, mfa: 'none', ts });
          continue;
        }
        if (lastLogin !== null && ts <= lastLogin) continue;
        const geo = travelling ? away : { ...p.home };
        if (lastGeo) {
          const kmh = haversineKm(geoOf(lastGeo), geoOf(geo)) / Math.max((ts - lastLogin) / HOUR, 1 / 60);
          if (kmh > MAX_BENIGN_KMH) continue;
        }
        let idx = d.second && fingerprints.length > 1 ? 1 : 0;
        if (d.newPhone && !mode) {
          newPhones += 1;
          fingerprints.push(fingerprintFor(b.runId, `${sellerId}:n${newPhones}`));
          idx = fingerprints.length - 1;
        }
        if (mode) idx = 0;                              // conference logins use the seller's first (main) device
        // Every seller logs in on cellular at home at least once (from anchor-2 on if not yet), so a mobile login from the
        // home city is never attacker-only (SIM swap).
        const mobile = d.mobile || (!travelling && !homeMobile && ts >= anchorDay - 2 * DAY);
        const weekday = new Date(day).getUTCDay() % 6 !== 0;
        const hotel = () => alloc.ip('residential', `hotel:${sellerId}:${day}`);
        const ip = mode === 'hotel' ? hotel()
          : mode === 'vpn' ? m.vpnIp
            : travelling
              ? (p.torHabit && d.tor ? m.torIp : p.vpnHabit && d.vpn ? m.vpnIp : mobile ? m.mobileIp : hotel())   // exits are kept abroad
              : mobile ? m.mobileIp                       // the phone app at home runs on cellular data
                : p.torHabit && d.tor ? m.torIp
                  : p.vpnHabit && d.vpn ? m.vpnIp
                    : m.officeIp && weekday && d.office ? m.officeIp
                      : m.homeIp;
        const channel = mode ? 'web' : mobile ? 'mobile' : 'web';
        if (mobile && !travelling) homeMobile = true;
        const common = { sellerId, deviceFingerprint: fingerprints[idx], ip, geo, userAgent: p.userAgents[Math.min(idx, p.userAgents.length - 1)], channel };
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
        const login = emitLogin(b, { ...common, mfa, ts, mfaFailures: d.mfaFail ? 1 : 0, mfaFailOutcome: mfa === 'push' ? 'denied' : 'failure' });
        const within = (dt) => ts + dt < toMs;
        const chores = ts >= choresFrom ? pending : new Set();
        if (attempt.first && new Date(day).getUTCDay() === p.payoutDow && within(5 * MIN)) {
          b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: d.amount, ts: ts + 5 * MIN });
        }
        const choreSwitch = chores.has('mfa_switch') && mfa !== 'none';
        if (mfa !== 'none' && (choreSwitch || (d.newPhone && d.reenrol) || d.mfaReenrol) && within(2 * MIN)) {
          // Re-enrolment (new phone / lost authenticator); some switch method (M1), e.g. sms -> totp, push -> totp.
          const method = choreSwitch || d.switchMethod ? otherMethod(mfa) : mfa;
          const desk = d.viaSupport && !choreSwitch ? { sellerId, channel: 'support' } : login.base;   // authenticator lost: support re-enrols it
          b.emit({ ...desk, type: 'MFA_RESET', outcome: 'success', change: { field: 'mfa', after: { method } }, ts: ts + 2 * MIN });
          if (method !== mfa) timeline.push({ ts: ts + 2 * MIN, method });
          mfa = method;
          pending.delete('mfa_switch');
        }
        if ((d.email || chores.has('email')) && within(4 * MIN)) {
          changes += 1;
          b.emit({ ...login.base, type: 'EMAIL_CHANGED', outcome: 'success', change: { field: 'email', after: changedEmailFor(sellerId, `benign:${b.runId}:${sellerId}:${changes}`) }, ts: ts + 4 * MIN });
          pending.delete('email');
        }
        if ((d.phone || chores.has('phone')) && within(6 * MIN)) {
          changes += 1;
          const after = phoneFor(`benign:${b.runId}:${sellerId}:${changes}`);
          const viaSupport = chores.has('phone') || d.viaSupport;
          const fields = viaSupport ? { sellerId, channel: 'support' } : login.base;   // support desk: no device, like a SIM-swap call
          b.emit({ ...fields, type: 'PHONE_CHANGED', outcome: 'success', change: { field: 'phone', after }, ts: ts + 6 * MIN });
          pending.delete('phone');
        }
        if ((d.bank || chores.has('bank')) && within(d.payoutAfter * MIN)) {
          changes += 1;
          b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: bankFor(b.runId, sellerId, `benign-${changes}`, d.last4) }, ts: ts + 3 * MIN });
          b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: d.amount2, ts: ts + d.payoutAfter * MIN });
          pending.delete('bank');
        }
        if (within(8 * HOUR)) b.emit({ ...login.base, type: 'SESSION_EXPIRED', ts: ts + 8 * HOUR });
        lastLogin = ts;
        lastGeo = geo;
      }
    }
  }
  return { mfaTimeline };
}
