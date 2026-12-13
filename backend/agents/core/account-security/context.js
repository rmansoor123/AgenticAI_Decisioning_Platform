// backend/agents/core/account-security/context.js
/** Gathers only the inputs the applicable features need, in parallel (keeps per-event latency low). */
import { FEATURE_DEFS, WINDOWS, appliesTo, featureParams } from './features.js';

export async function gatherInputs(event, history, { accountId, defs = FEATURE_DEFS }) {
  const need = new Set(defs.filter(d => appliesTo(d, event.type)).map(d => d.id));
  const has = (...ids) => ids.some(id => need.has(id));
  const t = Date.parse(event.ts);
  const since = (sec) => new Date(t - sec * 1000).toISOString();
  const self = event.type === 'LOGIN_FAILED' ? 1 : 0;
  const fails = async (by, key) => {
    if (!key) return null;
    const [m15, h1, h24] = await Promise.all(['m15', 'h1', 'h24'].map(w => history.countEvents({ by, key, type: 'LOGIN_FAILED', sinceIso: since(WINDOWS[w]), untilIso: event.ts })));
    return { m15: m15 + self, h1: h1 + self, h24: h24 + self };
  };
  const [device, session, previousSession, ipRep, identity, loginHours, changes72h, external7d, account, ip, deviceFails] = await Promise.all([
    has('device_new', 'device_untrusted') && event.deviceId ? history.device(event.deviceId) : null,
    has('session_mismatch') && event.sessionId ? history.session(event.sessionId) : null,
    has('travel_kmh') ? history.previousSession(accountId, event.ts, event.sessionId ?? null).then(async (s) => ({ s, rep: s?.ip ? await history.ipReputation(s.ip) : null })) : null,
    has('network_risk', 'ip_abuse', 'travel_kmh') && event.ip ? history.ipReputation(event.ip) : null,
    has('mfa_method') ? history.identity(accountId) : null,
    has('login_hour_deviation') ? history.loginHours(accountId, event.ts, featureParams('login_hour_deviation').baselineLogins) : null,
    has('recent_sensitive_changes') ? history.countChanges(accountId, since(WINDOWS.h72), event.ts) : null,
    has('external_restriction_7d') ? history.externalSignals(accountId, since(WINDOWS.d7), event.ts) : null,
    has('fail_velocity_account') ? fails('account', accountId) : null,
    has('fail_velocity_ip') ? fails('ip', event.ip) : null,
    has('fail_velocity_device') ? fails('device', event.deviceId) : null
  ]);
  // travel_kmh (ato-features-v2) also needs the previous session IP's reputation
  return { device, session, previousSession: previousSession?.s ?? null, previousIpRep: previousSession?.rep ?? null, ipRep, identity, loginHours, changes72h, external7d, failCounts: { account, ip, device: deviceFails } };
}
