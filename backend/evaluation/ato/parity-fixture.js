// backend/evaluation/ato/parity-fixture.js
/**
 * The Node <-> Python feature parity fixture (plan ATO-4 ruling 3). Cases are captured from the PRODUCTION scoring path
 * (scoreAuthEvent through the replay's capturing scorer, onInputs + onFeatures) on one seeded plan, plus hand-made edge
 * cases. Each case is tokenised (ids and IPs -> stable placeholders, equality inside the case kept) and checked to recompute
 * to the captured signals before it is accepted (fixture_not_faithful otherwise). Evaluation-only.
 * Regenerate: node backend/evaluation/ato/parity-fixture.js --write
 */
import { writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { computeFeatures, FEATURES_VERSION, SCORED_TYPES } from '../../agents/core/account-security/features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING, toModelVector } from '../../agents/core/account-security/model-vector.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { replayPlan } from './replay.js';
import { planFor } from './datasets.js';
import { PARITY_SEED } from './seeds.js';

export const PARITY_FIXTURE_URL = new URL('../../ml-training/ato/fixtures/feature-parity.json', import.meta.url);
const pick = (o, keys) => (o ? Object.fromEntries(keys.map(k => [k, o[k] ?? null])) : null);
const geo = (g) => (g ? { lat: g.lat ?? null, lon: g.lon ?? null } : null);

/** Only the fields the features read (features.js computeRaw), null for absent ones. */
export const exportEvent = (e) => ({ type: e.type, ts: e.ts, deviceId: e.deviceId ?? null, sessionId: e.sessionId ?? null, ip: e.ip ?? null, geo: geo(e.geo) });
export function exportInputs(i) {
  return {
    device: pick(i.device, ['firstSeen', 'loginCount']),
    session: pick(i.session, ['deviceId', 'ip']),
    previousSession: i.previousSession ? { createdAt: i.previousSession.createdAt ?? null, geo: geo(i.previousSession.geo) } : null,
    ipRep: pick(i.ipRep, ['networkType', 'abuseScore']),
    previousIpRep: pick(i.previousIpRep, ['networkType']),
    identity: i.identity ? { mfa: { enabled: i.identity.mfa?.enabled === true, method: i.identity.mfa?.method ?? null } } : null,
    loginHours: Array.isArray(i.loginHours) ? [...i.loginHours] : null,
    changes72h: i.changes72h ?? null,
    external7d: i.external7d ?? null,
    failCounts: { account: i.failCounts?.account ?? null, ip: i.failCounts?.ip ?? null, device: i.failCounts?.device ?? null }
  };
}

/** Ids and IPs -> placeholders (`dev-1`, `ses-1`, `ip-1`), one table per case, so only equality survives. */
export function tokenizeCase({ event, inputs }) {
  const maps = { dev: new Map(), ses: new Map(), ip: new Map() };
  const tok = (kind, v) => { if (v === null || v === undefined) return null; const m = maps[kind]; if (!m.has(v)) m.set(v, `${kind}-${m.size + 1}`); return m.get(v); };
  const e = { ...event, deviceId: tok('dev', event.deviceId), sessionId: tok('ses', event.sessionId), ip: tok('ip', event.ip) };
  const i = structuredClone(inputs);
  if (i.session) i.session = { deviceId: tok('dev', i.session.deviceId), ip: tok('ip', i.session.ip) };
  return { event: e, inputs: i };
}

const T = '2026-12-01T10:00:00.000Z';
const base = { device: null, session: null, previousSession: null, ipRep: null, previousIpRep: null, identity: null, loginHours: null, changes72h: 0, external7d: 0, failCounts: { account: null, ip: null, device: null } };
const ev = (over) => ({ type: 'LOGIN_SUCCESS', ts: T, deviceId: 'dev-1', sessionId: 'ses-1', ip: 'ip-1', geo: { lat: 35.68, lon: 139.69 }, ...over });
/** Hand-made edge cases (names are stable; each recomputes through computeFeatures at build time). */
export const EDGE_CASES = Object.freeze([
  ['travel_vpn_egress_is_null', ev({}), { ...base, previousSession: { createdAt: '2026-12-01T09:00:00.000Z', geo: { lat: 51.51, lon: -0.13 } }, ipRep: { networkType: 'vpn', abuseScore: 10 } }],
  ['travel_previous_tor_is_null', ev({}), { ...base, previousSession: { createdAt: '2026-12-01T09:00:00.000Z', geo: { lat: 51.51, lon: -0.13 } }, ipRep: { networkType: 'residential', abuseScore: 0 }, previousIpRep: { networkType: 'tor' } }],
  ['travel_below_100km_is_null', ev({ geo: { lat: 51.6, lon: -0.1 } }), { ...base, previousSession: { createdAt: '2026-12-01T09:59:00.000Z', geo: { lat: 51.51, lon: -0.13 } } }],
  ['travel_impossible_floor_one_minute', ev({}), { ...base, previousSession: { createdAt: '2026-12-01T09:59:59.000Z', geo: { lat: 51.51, lon: -0.13 } } }],
  ['travel_missing_geo_is_null', ev({ geo: null }), { ...base, previousSession: { createdAt: '2026-12-01T09:00:00.000Z', geo: { lat: 51.51, lon: -0.13 } } }],
  ['failed_login_counts_itself', ev({ type: 'LOGIN_FAILED', sessionId: null }), { ...base, failCounts: { account: { m15: 4, h1: 6, h24: 12 }, ip: { m15: 21, h1: 21, h24: 21 }, device: null } }],
  ['unknown_device_is_new_and_not_untrusted', ev({}), { ...base }],
  ['known_device_with_two_logins_is_untrusted', ev({}), { ...base, device: { firstSeen: '2026-11-20T00:00:00.000Z', loginCount: 2 } }],
  ['session_mismatch_device', ev({ type: 'BANK_CHANGED', deviceId: 'dev-2' }), { ...base, session: { deviceId: 'dev-1', ip: 'ip-1' } }],
  ['session_mismatch_ip_only', ev({ type: 'PAYOUT_REQUESTED', ip: 'ip-2' }), { ...base, session: { deviceId: 'dev-1', ip: 'ip-1' } }],
  ['login_hours_circular_distance', ev({ ts: '2026-12-01T23:30:00.000Z' }), { ...base, loginHours: [1, 1, 2, 2, 3] }],
  ['recent_changes_and_external_restriction_unknown_is_null', ev({ type: 'PAYOUT_REQUESTED' }), { ...base, changes72h: null, external7d: null }],
  ['external_restriction_present', ev({ type: 'PAYOUT_REQUESTED' }), { ...base, external7d: 1 }],
  ['recent_sensitive_changes_present', ev({ type: 'PAYOUT_REQUESTED' }), { ...base, changes72h: 2 }],
  ['failed_login_device_over_ramp', ev({ type: 'LOGIN_FAILED', sessionId: null }), { ...base, failCounts: { account: null, ip: null, device: { m15: 30, h1: 40, h24: 60 } } }],
  ['travel_fractional_between_ramp_ends', ev({}), { ...base, previousSession: { createdAt: '2026-12-01T08:30:00.000Z', geo: { lat: 45.68, lon: 139.69 } } }],
  ['travel_just_over_100km_floor', ev({}), { ...base, previousSession: { createdAt: '2026-12-01T09:00:00.000Z', geo: { lat: 34.68, lon: 139.69 } } }],
  ['fail_velocity_m15_only', ev({ type: 'LOGIN_FAILED', sessionId: null }), { ...base, failCounts: { account: { m15: 6, h1: 1, h24: 1 }, ip: { m15: 12, h1: 1, h24: 1 }, device: { m15: 7, h1: 2, h24: 2 } } }],
  ['fail_velocity_h1_only', ev({ type: 'LOGIN_FAILED', sessionId: null }), { ...base, failCounts: { account: { m15: 1, h1: 12, h24: 12 }, ip: { m15: 1, h1: 30, h24: 30 }, device: { m15: 1, h1: 11, h24: 11 } } }],
  ['fail_velocity_h24_only', ev({ type: 'LOGIN_FAILED', sessionId: null }), { ...base, failCounts: { account: { m15: 0, h1: 0, h24: 25 }, ip: { m15: 0, h1: 0, h24: 60 }, device: { m15: 0, h1: 0, h24: 22 } } }],
  ['login_hours_small_deviation', ev({ ts: '2026-12-01T11:00:00.000Z' }), { ...base, loginHours: [5, 6, 6, 7, 5] }],
  ['login_hours_wrap_around_midnight', ev({ ts: '2026-12-01T01:00:00.000Z' }), { ...base, loginHours: [21, 21, 22, 20, 21] }],
  ['login_hours_opposite_side', ev({ ts: '2026-12-01T14:00:00.000Z' }), { ...base, loginHours: [9, 9, 10, 10, 9] }],
  ['session_match_is_none', ev({ type: 'EMAIL_CHANGED' }), { ...base, session: { deviceId: 'dev-1', ip: 'ip-1' } }],
  ['session_unknown_device_is_null', ev({ type: 'MFA_RESET' }), { ...base, session: { deviceId: null, ip: 'ip-1' } }],
  ['mfa_disabled_is_none_and_unknown_network', ev({}), { ...base, identity: { mfa: { enabled: false, method: null } }, ipRep: { networkType: 'satellite', abuseScore: null } }]
].map(([name, event, inputs]) => Object.freeze({ name, event, inputs })));

function asCase(name, event, inputs, captured = null) {
  const { signal } = computeFeatures(event, inputs);
  if (captured && JSON.stringify(signal) !== JSON.stringify(captured)) throw Object.assign(new Error(`fixture case ${name} does not recompute to the captured signals`), { code: 'fixture_not_faithful' });
  return { name, event, inputs, signal, vector: toModelVector(signal) };
}

export async function buildParityFixture({ seed = PARITY_SEED, perType = 20 } = {}) {
  const plan = planFor(seed);
  const features = new Map();
  const captured = new Map();   // eventId -> { event: the NORMALIZED event the scorer saw, inputs }
  // Plan events carry deviceFingerprint and no coordinates; the scorer saw the normalized event (event-schema.js:65-72:
  // deviceId = sha256(account:fp), geo lat/lon from the city table), so the event is captured at score time, never rebuilt.
  await replayPlan({ plan, weights: ATO_WEIGHTS, capture: (id, f) => features.set(id, f), captureInputs: (id, i, normalized) => captured.set(id, { event: normalized, inputs: i }) });
  const byType = new Map([...SCORED_TYPES].map(t => [t, []]));
  for (const e of plan.events) if (SCORED_TYPES.has(e.type) && features.has(e.eventId)) byType.get(e.type).push(e.eventId);
  const cases = [];
  for (const [type, ids] of byType) {
    const step = Math.max(1, Math.floor(ids.length / perType));   // evenly spaced, deterministic picks
    let taken = 0;
    for (let k = 0; k < ids.length && taken < perType; k += step, taken++) {
      const { event: normalized, inputs } = captured.get(ids[k]);
      const t = tokenizeCase({ event: exportEvent(normalized), inputs: exportInputs(inputs) });
      cases.push(asCase(`replay:${type}:${String(cases.length + 1).padStart(3, '0')}`, t.event, t.inputs, features.get(ids[k]).signal));
    }
  }
  for (const c of EDGE_CASES) cases.push(asCase(`edge:${c.name}`, c.event, c.inputs));
  return { featuresVersion: FEATURES_VERSION, modelFeatureIds: [...MODEL_FEATURE_IDS], missing: MODEL_MISSING, cases };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes('--write')) { console.log('Usage: node backend/evaluation/ato/parity-fixture.js --write   (regenerates backend/ml-training/ato/fixtures/feature-parity.json; free, offline)'); process.exit(0); }
  buildParityFixture().then((fx) => { writeFileSync(PARITY_FIXTURE_URL, `${JSON.stringify(fx, null, 1)}\n`); console.log(`wrote ${fx.cases.length} cases (${fx.featuresVersion})`); })
    .catch((err) => { console.error(`parity-fixture: ${err.code || err.message}`); process.exit(1); });
}
