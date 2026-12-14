// backend/services/ato/simulator/campaigns.js
/** The five attack campaigns of spec §5, each with a campaignId and ground-truth labels. ATO-1 has no platform step-up
 *  (ruling 11): MFA prompts come only from the account's configured MFA at login. Targets never overlap within a run. */
import { hashInt } from './rng.js';
import { ATTACKER_CITIES, ATTACK_INFRA, USER_AGENTS } from './personas.js';
import { MIN, DAY, emitLogin, bankFor, stagesOf, fingerprintFor, changedEmailFor, phoneFor, payoutAmount } from './plan-builder.js';

// Fix round 2: browser-based attackers (phishing, hijack, MFA fatigue) use a common browser UA drawn from the same pool
// benign sellers use; the hijacker replays the cookie through a VPN exit.
// Fix round 1 (label leakage): no emitted field names the campaign, attack type or attacker role. Devices use the one
// opaque fingerprint format, IPs come from the plan's shared allocator (ctx.alloc), emails/phones/amounts from the
// shared builders; the campaign id only seeds hash keys and the labels.

const attackerGeo = (campaignId, i) => {
  const [country, city] = ATTACKER_CITIES[hashInt(`${campaignId}:geo:${i}`) % ATTACKER_CITIES.length];
  return { country, city };
};
const startAt = (rng, liveFrom, liveTo, span) => liveFrom + rng.int(0, Math.max(0, Math.floor((liveTo - liveFrom - span) / 1000))) * 1000;
function pickTargets(members, rng, taken, n, predicate) {
  const out = rng.shuffle(members).filter(m => !taken.has(m.seller.sellerId) && predicate(m)).slice(0, Math.max(0, n));
  for (const m of out) taken.add(m.seller.sellerId);
  return out;
}
function record(b, { campaignId, attackType, member, sessionIds, keys, hijack = false }) {
  b.label({ campaignId, attackType, sellerId: member.seller.sellerId, sessionIds, eventKeys: keys, stages: stagesOf(keys.map(k => b.items[k].type), { hijack }) });
  return member.seller.sellerId;
}
const atkDevice = (runId, campaignId, i) => fingerprintFor(runId, `${campaignId}:${i}`);
const attackBank = (runId, sellerId, campaignId) => bankFor(runId, sellerId, campaignId, hashInt(`${campaignId}:last4`));

function credentialStuffing(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId, alloc, methodAt }) {
  const t0 = startAt(rng, liveFrom, liveTo, 10 * MIN);
  // Tool user agents on hosting/vpn/tor are a realistic tendency; benign integrations cover every slot (ensureDiversity).
  const infra = ATTACK_INFRA.map(([type, userAgent], i) => ({
    ip: alloc.ip(type, `${campaignId}:infra:${i}`), geo: attackerGeo(campaignId, i),
    deviceFingerprint: atkDevice(runId, campaignId, i), userAgent
  }));
  const n = Math.min(8, Math.max(3, Math.floor(members.length * 0.3)));
  const easy = pickTargets(members, rng, taken, 2, m => methodAt(m.seller.sellerId, t0) === 'none');   // successes only without MFA
  const targets = [...easy, ...pickTargets(members, rng, taken, n - easy.length, () => true)];
  const winners = new Set(easy.map(m => m.seller.sellerId));
  const ids = targets.map((m, j) => {
    const sellerId = m.seller.sellerId;
    const keys = [];
    const sessionIds = [];
    const attempts = rng.int(3, 6);
    for (let a = 0; a < attempts; a++) {
      const x = infra[(j + a) % infra.length];
      keys.push(b.emit({ ...x, sellerId, type: 'LOGIN_FAILED', outcome: 'failure', channel: 'api', ts: t0 + j * 20_000 + a * 4_000 }));
    }
    if (winners.has(sellerId)) {
      const x = infra[j % infra.length];
      const sessionId = b.session();
      sessionIds.push(sessionId);
      keys.push(b.emit({ ...x, sellerId, type: 'LOGIN_SUCCESS', sessionId, outcome: 'success', channel: 'api', ts: t0 + j * 20_000 + attempts * 4_000 + 2_000 }));
    }
    return record(b, { campaignId, attackType: 'credential_stuffing', member: m, sessionIds, keys });
  });
  return ids.length >= 3 ? { targets: ids } : { skipped: 'not_enough_targets' };
}

function phishing(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId, alloc, methodAt }) {
  const [m] = pickTargets(members, rng, taken, 1, () => true);
  if (!m) return { skipped: 'no_target' };
  const sellerId = m.seller.sellerId;
  // F6: the configured-MFA prompts precede the login by up to 20 s, so the campaign starts >= 1 min into the live window
  // (labelled events never precede liveFrom, whatever the seed).
  const t0 = startAt(rng, liveFrom + MIN, liveTo, 16 * MIN);
  const login = emitLogin(b, { sellerId, deviceFingerprint: atkDevice(runId, campaignId, 0), ip: alloc.ip('residential', `${campaignId}:proxy`), geo: attackerGeo(campaignId, 0), userAgent: rng.pick(USER_AGENTS), mfa: methodAt(sellerId, t0 - 20_000), ts: t0 });
  const keys = [...login.keys];
  keys.push(b.emit({ ...login.base, type: 'EMAIL_CHANGED', outcome: 'success', change: { field: 'email', after: changedEmailFor(sellerId, campaignId) }, ts: t0 + 4 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: attackBank(runId, sellerId, campaignId) }, ts: t0 + 9 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: payoutAmount(rng), ts: t0 + 15 * MIN }));
  return { targets: [record(b, { campaignId, attackType: 'phishing', member: m, sessionIds: [login.sessionId], keys })] };
}

function simSwap(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId, alloc, methodAt }) {
  const t0 = startAt(rng, liveFrom, liveTo, 20 * MIN);
  // Prefer an account whose method at the attack start is sms (N2: benign switches change it over time).
  let [m] = pickTargets(members, rng, taken, 1, x => methodAt(x.seller.sellerId, t0) === 'sms');
  if (!m) [m] = pickTargets(members, rng, taken, 1, () => true);
  if (!m) return { skipped: 'no_target' };
  const sellerId = m.seller.sellerId;
  const support = { sellerId, channel: 'support', outcome: 'success' };
  const keys = [
    b.emit({ ...support, type: 'PHONE_CHANGED', change: { field: 'phone', after: phoneFor(`${campaignId}:${sellerId}`) }, ts: t0 }),
    b.emit({ ...support, type: 'MFA_RESET', change: { field: 'mfa', after: { method: 'sms' } }, ts: t0 + 2 * MIN })
  ];
  const login = emitLogin(b, { sellerId, deviceFingerprint: atkDevice(runId, campaignId, 0), ip: alloc.ip('mobile', `${campaignId}:mobile`), geo: { ...m.persona.home }, userAgent: USER_AGENTS[2], mfa: 'sms', ts: t0 + 5 * MIN, channel: 'mobile' });
  keys.push(...login.keys);
  keys.push(b.emit({ ...login.base, type: 'EMAIL_CHANGED', outcome: 'success', change: { field: 'email', after: changedEmailFor(sellerId, campaignId) }, ts: t0 + 9 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: attackBank(runId, sellerId, campaignId) }, ts: t0 + 13 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: payoutAmount(rng), ts: t0 + 19 * MIN }));
  return { targets: [record(b, { campaignId, attackType: 'sim_swap', member: m, sessionIds: [login.sessionId], keys })] };
}

function sessionHijack(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId, alloc, methodAt }) {
  const [m] = pickTargets(members, rng, taken, 1, () => true);
  if (!m) return { skipped: 'no_target' };
  const sellerId = m.seller.sellerId;
  // Like phishing (F6): the victim's configured-MFA prompts precede the login by up to 20 s, so start >= 1 min in.
  const t0 = startAt(rng, liveFrom + MIN, liveTo, 12 * MIN);
  // The victim's own (benign, unlabelled) login creates the session the attacker then replays.
  const victim = emitLogin(b, { sellerId, deviceFingerprint: m.fingerprints[0], ip: m.homeIp, geo: { ...m.persona.home }, userAgent: m.persona.userAgents[0], mfa: methodAt(sellerId, t0 - 20_000), ts: t0 });
  const attacker = { sellerId, sessionId: victim.sessionId, deviceFingerprint: atkDevice(runId, campaignId, 0), ip: alloc.ip('vpn', `${campaignId}:exit`), geo: attackerGeo(campaignId, 0), userAgent: rng.pick(USER_AGENTS), channel: 'web' };
  const keys = [
    b.emit({ ...attacker, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: attackBank(runId, sellerId, campaignId) }, ts: t0 + 6 * MIN }),
    b.emit({ ...attacker, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: payoutAmount(rng), ts: t0 + 10 * MIN })
  ];
  return { targets: [record(b, { campaignId, attackType: 'session_hijack', member: m, sessionIds: [victim.sessionId], keys, hijack: true })] };
}

function mfaFatigue(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId, alloc, methodAt, methodStable }) {
  const prompts = rng.int(3, 7);
  const t0 = startAt(rng, liveFrom, liveTo, 20 * MIN);
  const ts = t0 + 20_000 + (prompts - 1) * 30_000;
  // N2: the account must be on push at the attack start and stay on it for the whole attack (no benign re-enrolment).
  const [m] = pickTargets(members, rng, taken, 1, x => methodAt(x.seller.sellerId, t0) === 'push' && methodStable(x.seller.sellerId, t0 - MIN, ts + 15 * MIN));
  if (!m) return { skipped: 'no_push_target' };
  const sellerId = m.seller.sellerId;
  const login = emitLogin(b, { sellerId, deviceFingerprint: atkDevice(runId, campaignId, 0), ip: alloc.ip('vpn', `${campaignId}:vpn`), geo: attackerGeo(campaignId, 0), userAgent: rng.pick(USER_AGENTS), mfa: 'push', mfaFailures: prompts - 1, mfaFailOutcome: 'denied', ts });
  const keys = [...login.keys];
  keys.push(b.emit({ ...login.base, type: 'MFA_RESET', outcome: 'success', change: { field: 'mfa', after: { method: 'totp' } }, ts: ts + 3 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: attackBank(runId, sellerId, campaignId) }, ts: ts + 8 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: payoutAmount(rng), ts: ts + 14 * MIN }));
  return { targets: [record(b, { campaignId, attackType: 'mfa_fatigue', member: m, sessionIds: [login.sessionId], keys })] };
}

// ATO-4 (plan ruling 16): one actor takes over several accounts from ONE attacker device through residential proxies,
// moves each account's payout to ONE mule account and requests a payout, 12 minutes apart. The mule token is derived
// from the campaign only (never from a seller), so it is shared. Baits (unlabelled, benign): two accounts of one small
// business, where the second logs in once from the first one's device (a shared device) and adopts the first one's payout
// account during history (a shared payout account), from its own home IP, and logs in from that device again inside the
// live window (Task 9 review: so the shared-device rule's precision is measured, not hidden by its 24 h window). Both are
// real false-positive sources for shared-device and shared-payout-account rules. Opt-in only (not in CAMPAIGN_TYPES).
const muleBank = (runId, campaignId) => bankFor(runId, `mule:${campaignId}`, campaignId, hashInt(`${campaignId}:mule`));
const RING_SPAN = 32 * MIN;

function takeoverRing(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId, alloc, methodAt }) {
  // A-m2: staggered victims need ~30 min plus the MFA lead; a shorter live window would push events past the anchor.
  if (liveTo - (liveFrom + MIN) < RING_SPAN) return { skipped: 'window_too_short' };
  const t0 = startAt(rng, liveFrom + MIN, liveTo, RING_SPAN);
  const victims = pickTargets(members, rng, taken, 3, () => true);
  if (victims.length < 2) return { skipped: 'not_enough_targets' };
  const device = atkDevice(runId, campaignId, 0);
  const userAgent = rng.pick(USER_AGENTS);
  const mule = muleBank(runId, campaignId);
  const ids = victims.map((m, i) => {
    const sellerId = m.seller.sellerId;
    const ts = t0 + i * 12 * MIN;
    const login = emitLogin(b, { sellerId, deviceFingerprint: device, ip: alloc.ip('residential', `${campaignId}:proxy:${i}`), geo: attackerGeo(campaignId, i), userAgent, mfa: methodAt(sellerId, ts - 20_000), ts });
    const keys = [...login.keys];
    keys.push(b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: mule }, ts: ts + 3 * MIN }));
    keys.push(b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: payoutAmount(rng), ts: ts + 6 * MIN }));
    return record(b, { campaignId, attackType: 'takeover_ring', member: m, sessionIds: [login.sessionId], keys });
  });
  const [owner, partner] = pickTargets(members, rng, taken, 2, () => true);   // bait accounts are never attack targets
  if (owner && partner) {
    const ts = Math.floor(liveFrom / DAY) * DAY - 3 * DAY + rng.pick(partner.persona.loginHours) * 3600e3 + rng.int(0, 59) * MIN;
    const login = emitLogin(b, { sellerId: partner.seller.sellerId, deviceFingerprint: owner.fingerprints[0], ip: partner.homeIp, geo: { ...partner.persona.home }, userAgent: partner.persona.userAgents[0], mfa: methodAt(partner.seller.sellerId, ts - 20_000), ts });
    b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: bankFor(runId, owner.seller.sellerId, 'initial', hashInt(`last4:${owner.seller.sellerId}`)) }, ts: ts + 5 * MIN });
    // the shared device again, inside the live window (drawn after every other ring draw: earlier events are unchanged)
    const liveTs = liveFrom + rng.int(1, Math.max(1, Math.floor((liveTo - liveFrom) / MIN) - 2)) * MIN;
    emitLogin(b, { sellerId: partner.seller.sellerId, deviceFingerprint: owner.fingerprints[0], ip: partner.homeIp, geo: { ...partner.persona.home }, userAgent: partner.persona.userAgents[0], mfa: methodAt(partner.seller.sellerId, liveTs - 20_000), ts: liveTs });
  }
  return { targets: ids };
}

export const CAMPAIGNS = Object.freeze({ credential_stuffing: credentialStuffing, phishing, sim_swap: simSwap, session_hijack: sessionHijack, mfa_fatigue: mfaFatigue, takeover_ring: takeoverRing });
