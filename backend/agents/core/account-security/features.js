// backend/agents/core/account-security/features.js
/** Feature maths over features.json (the single definition; ATO-4 ports the same file to Python). Pure: inputs come
 *  from context.js, so the same event + inputs always give the same raw values and signals. */
import { readFileSync } from 'fs';
import { haversineKm } from './geo.js';

const DEFS = JSON.parse(readFileSync(new URL('./features.json', import.meta.url), 'utf8'));
export const FEATURES_VERSION = DEFS.version;
/** Feature versions whose weights files stay valid: this version plus those declared in features.json weightsCompatibleWith. */
export const WEIGHTS_COMPATIBLE_FEATURES = Object.freeze([DEFS.version, ...(DEFS.weightsCompatibleWith || [])]);
export const FEATURE_DEFS = Object.freeze(DEFS.features.map(f => Object.freeze(f)));
export const SCORED_TYPES = new Set(DEFS.scoredTypes);
export const ROUNDING = DEFS.rounding;
export const WINDOWS = Object.freeze({ ...DEFS.windows });
const BY_ID = new Map(FEATURE_DEFS.map(f => [f.id, f]));
export const featureParams = (id) => BY_ID.get(id)?.params || {};

export function ramp(x, from, to) {
  if (x <= from) return 0;
  if (x >= to) return 1;
  return (x - from) / (to - from);
}

export function applyTransform(transform, raw) {
  if (raw === null || raw === undefined) return null;
  switch (transform.kind) {
    case 'identity': return Number(raw);
    case 'ramp': return ramp(Number(raw), transform.from, transform.to);
    case 'lookup': return Object.hasOwn(transform.map, raw) ? transform.map[raw] : (transform.default ?? null);
    case 'max_ramp': return Math.max(...Object.entries(transform.windows).map(([w, [a, b]]) => ramp(Number(raw[w] ?? 0), a, b)));
    default: throw new Error(`unknown transform kind: ${transform.kind}`);
  }
}

export const appliesTo = (def, type) => def.status !== 'reserved' && (!def.appliesTo || def.appliesTo.includes(type));
const geoOk = (g) => Boolean(g) && Number.isFinite(g.lat) && Number.isFinite(g.lon);
const circularHours = (a, b) => { const d = Math.abs(a - b) % 24; return Math.min(d, 24 - d); };

function computeRaw(def, event, inputs) {
  switch (def.id) {
    case 'device_new':
      if (!event.deviceId) return null;
      return inputs.device && inputs.device.firstSeen < event.ts ? 0 : 1;
    case 'device_untrusted': {
      if (!event.deviceId) return null;
      const d = inputs.device;
      if (!d || !(d.firstSeen < event.ts)) return 0;
      return (Number(d.loginCount) || 0) < def.params.minLogins ? 1 : 0;
    }
    case 'travel_kmh': {
      const p = inputs.previousSession;
      if (!p || !geoOk(p.geo) || !geoOk(event.geo)) return null;
      // ato-features-v2: anonymising / datacenter egress on either side says nothing about where the user is
      const anon = def.params.anonymisingNetworkTypes || [];
      if (anon.includes(inputs.ipRep?.networkType) || anon.includes(inputs.previousIpRep?.networkType)) return null;
      const km = haversineKm(p.geo, event.geo);
      if (!(km >= def.params.minDistanceKm)) return null;
      const hours = Math.max((Date.parse(event.ts) - Date.parse(p.createdAt)) / 3600e3, 1 / 60);
      return km / hours;
    }
    case 'network_risk': return inputs.ipRep?.networkType ?? null;
    case 'ip_abuse': return Number.isFinite(inputs.ipRep?.abuseScore) ? inputs.ipRep.abuseScore : null;
    case 'login_hour_deviation': {
      const hours = inputs.loginHours || [];
      if (hours.length < def.params.minLogins) return null;
      const h = new Date(event.ts).getUTCHours();
      return Math.min(...hours.map(x => circularHours(h, x)));
    }
    case 'fail_velocity_account': return inputs.failCounts?.account ?? null;
    case 'fail_velocity_ip': return inputs.failCounts?.ip ?? null;
    case 'fail_velocity_device': return inputs.failCounts?.device ?? null;
    case 'mfa_method': {
      const id = inputs.identity;
      if (!id) return null;
      return id.mfa?.enabled ? (id.mfa.method || 'none') : 'none';
    }
    case 'recent_sensitive_changes': return inputs.changes72h ?? null;
    case 'action_sensitivity': return event.type;
    case 'session_mismatch': {
      if (!event.sessionId || !inputs.session || !event.deviceId || !inputs.session.deviceId) return null;
      if (inputs.session.deviceId !== event.deviceId) return 'device';
      if (inputs.session.ip !== event.ip) return 'ip';
      return 'none';
    }
    case 'external_restriction_7d': return inputs.external7d ?? null;
    default: return null;
  }
}

export function computeFeatures(event, inputs, defs = FEATURE_DEFS) {
  const raw = {};
  const signal = {};
  for (const def of defs) {
    if (!appliesTo(def, event.type)) { raw[def.id] = null; signal[def.id] = null; continue; }
    let r = computeRaw(def, event, inputs || {});
    if (typeof r === 'number' && !Number.isFinite(r)) r = null;   // non-finite is missing, never propagated
    raw[def.id] = r;
    signal[def.id] = applyTransform(def.transform, r);
  }
  return { raw, signal };
}
