// backend/agents/core/account-security/event-schema.js
/** Validates and normalizes one auth event (ATO spec §4). The device fingerprint is hashed into a device id and dropped;
 *  the user agent is untrusted text (control characters stripped, 256 code points). Geo coordinates come from the
 *  static city table only (R6). The raw fingerprint is also returned beside the event (never inside it) so the domain wiring
 *  can derive a keyed cross-account device key (ATO-4); it is never stored. */
import { AUTH_EVENT_TYPES, CHANGE_EVENT_FIELDS, MFA_METHODS, EVENT_OUTCOMES, EVENT_CHANNELS } from './event-types.js';
import { deviceIdFor } from './devices.js';
import { cityGeo } from './geo.js';
import { assertField, isIsoTs } from './fields.js';

/** Shared id grammars (F5: exported once; the domain wiring re-exports them). */
export const ENTITY_ID_RE = /^[A-Za-z0-9:_.-]{1,128}$/;
export const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ID = ENTITY_ID_RE;
const RUN = RUN_ID_RE;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

export const cleanText = (v, max) => [...String(v).replace(CONTROL, '')].slice(0, max).join('');
const fail = (reason) => ({ ok: false, reason });

function normalizeChange(field, change) {
  if (!change || change.field !== field) return null;
  const after = change.after;
  if (field === 'email') return typeof after === 'string' && after.length <= 254 && /^[^@\s]+@[^@\s]+$/.test(after) ? { field, after } : null;
  if (field === 'phone') return typeof after === 'string' && /^\+?[0-9 -]{6,20}$/.test(after) ? { field, after } : null;
  if (field === 'mfa') return after && MFA_METHODS.includes(after.method) ? { field, after: { method: after.method } } : null;
  if (field === 'bank') return after && /^[A-Za-z0-9_]{8,64}$/.test(String(after.token)) && /^\d{4}$/.test(String(after.last4)) ? { field, after: { token: after.token, last4: String(after.last4) } } : null;
  return null;
}

export function normalizeAuthEvent(raw, { accountField = 'accountId', requireSimulated = true } = {}) {
  assertField(accountField);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('not_an_object');
  if (raw.schemaVersion !== 1) return fail('schema_version');
  if (!AUTH_EVENT_TYPES.includes(raw.type)) return fail('unknown_type');
  if (!ID.test(String(raw.eventId ?? ''))) return fail('event_id');
  const accountId = raw[accountField];
  if (!ID.test(String(accountId ?? ''))) return fail('account_id');
  if (requireSimulated && (raw.simulated !== true || !RUN.test(String(raw.runId ?? '')))) return fail('not_simulated');
  if (!isIsoTs(raw.ts)) return fail('ts');
  if (raw.sessionId != null && !ID.test(String(raw.sessionId))) return fail('session_id');
  if (raw.ip != null && !IPV4.test(String(raw.ip))) return fail('ip');
  const fp = raw.deviceFingerprint == null ? null : String(raw.deviceFingerprint);
  if (fp !== null && (fp.length === 0 || fp.length > 128)) return fail('fingerprint');
  const country = raw.geo?.country == null ? null : String(raw.geo.country);
  if (country !== null && !/^[A-Z]{2}$/.test(country)) return fail('geo');
  const city = raw.geo?.city == null ? null : cleanText(raw.geo.city, 64);
  const place = country && city ? cityGeo(country, city) : null;
  const field = CHANGE_EVENT_FIELDS[raw.type];
  const change = field ? normalizeChange(field, raw.change) : null;
  if (field && !change) return fail('change');
  let amount = null;
  if (raw.type === 'PAYOUT_REQUESTED') {
    amount = Number(raw.amount);
    if (raw.amount === null || raw.amount === undefined || !(Number.isFinite(amount) && amount >= 0 && amount <= 1e7)) return fail('amount');
  }
  if (raw.mfaMethod != null && !MFA_METHODS.includes(raw.mfaMethod)) return fail('mfa_method');
  if (raw.outcome != null && !EVENT_OUTCOMES.includes(raw.outcome)) return fail('outcome');
  if (raw.channel != null && !EVENT_CHANNELS.includes(raw.channel)) return fail('channel');
  const id = String(accountId);
  return {
    ok: true,
    accountId: id,
    fingerprint: fp,
    event: {
      schemaVersion: 1, eventId: raw.eventId, type: raw.type, [accountField]: id, sessionId: raw.sessionId ?? null,
      deviceId: fp ? deviceIdFor(id, fp) : null, ip: raw.ip ?? null,
      geo: country || city ? { country, city, lat: place?.lat ?? null, lon: place?.lon ?? null } : null,
      userAgent: raw.userAgent == null ? null : cleanText(raw.userAgent, 256), outcome: raw.outcome ?? null,
      mfaMethod: raw.mfaMethod ?? null, channel: raw.channel ?? null, change, amount, ts: raw.ts,
      simulated: raw.simulated === true, runId: raw.runId ?? null
    }
  };
}
