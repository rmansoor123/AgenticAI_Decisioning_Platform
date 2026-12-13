// backend/agents/specialized/session-timeline.js
/**
 * get_session_timeline (ATO spec §6; plan ATO-2 ruling 13): read-only view of one session from the identity layer for
 * the ATO agent's grey-zone review. Returns no IP, email, phone or bank values (only which fields changed).
 * Controller ruling H3: ATO containment is shadow, so attacker-controlled free text in a tool result would reach the LLM
 * and the stored evidence. The output therefore carries NO user agent (only a `uaChanged` boolean) and no other free
 * text: every string is enum- or grammar-checked (event type, status, outcome, network type, MFA method, band, trust,
 * journal field, ISO-2 country, ISO timestamp) and anything else becomes null (city is free text and is never returned).
 * Every limited read is bounded by the session's createdAt (events also by lastSeenAt, newest first: fix m6). Uses the database factory (new code).
 */
import { SessionStore } from '../core/account-security/sessions.js';
import { DeviceStore } from '../core/account-security/devices.js';
import { EventStore } from '../core/account-security/events.js';
import { ChangeJournal, JOURNAL_FIELDS } from '../core/account-security/journal.js';
import { AUTH_EVENT_TYPES, MFA_METHODS, EVENT_OUTCOMES } from '../core/account-security/event-types.js';
import { NETWORK_TYPES } from '../core/account-security/ip-reputation.js';
import { BAND_RANK } from '../core/account-security/bands.js';
import { isIsoTs } from '../core/account-security/fields.js';

export const GREY_REVIEW_TYPE = 'ato_grey_review';
const ACCOUNT = 'sellerId';
const ID_RE = /^[A-Za-z0-9:_.-]{1,128}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const SESSION_STATUSES = ['ACTIVE', 'EXPIRED', 'REVOKED'];
const DEVICE_TRUST = ['new', 'known', 'trusted'];
const BANDS = Object.keys(BAND_RANK);
const empty = () => ({ session: null, device: null, events: [], changes: [], deviceSwitch: false, uaChanged: false });
const factoryDb = async () => (await import('../../shared/common/database-factory.js')).getDbOps();

/** Whitelist helpers: a value is returned only when it already is one of the structured forms, else null. */
const oneOf = (list, v) => (typeof v === 'string' && list.includes(v) ? v : null);
const country = (v) => (typeof v === 'string' && COUNTRY_RE.test(v) ? v : null);
const iso = (v) => (typeof v === 'string' && isIsoTs(v) ? v : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
/** Exclusive upper bound of the session's window: just after lastSeenAt (events are ts-bounded below by createdAt). */
const untilOf = (s) => (iso(s.lastSeenAt) && s.lastSeenAt >= s.createdAt ? new Date(Date.parse(s.lastSeenAt) + 1).toISOString() : null);

export function createSessionTimelineTool({ getDb = null } = {}) {
  return async ({ sellerId, sessionId } = {}) => {
    if (!ID_RE.test(String(sellerId ?? '')) || !ID_RE.test(String(sessionId ?? ''))) return { success: false, error: 'sellerId and sessionId are required' };
    const db = getDb ? getDb() : await factoryDb();
    if (!db) return { success: false, error: 'database unavailable' };
    const g = () => db;
    const s = await new SessionStore({ getDb: g, accountField: ACCOUNT }).get(sessionId);
    if (!s || s.sellerId !== sellerId || !iso(s.createdAt)) return { success: true, data: empty() };
    const [device, events, journal] = await Promise.all([
      s.deviceId ? new DeviceStore({ getDb: g, accountField: ACCOUNT }).get(s.deviceId) : null,
      // fix m6: the session's own ts window [createdAt, lastSeenAt], newest 200 account events first, so neither a busier
      // later session of the account nor old history can push this session's newest events (the one under review) out
      new EventStore({ getDb: g, accountField: ACCOUNT }).list({ by: 'account', key: sellerId, sinceIso: s.createdAt, untilIso: untilOf(s), limit: 200, order: 'desc' }),
      new ChangeJournal({ getDb: g, accountField: ACCOUNT, actors: ['seller', 'analyst', 'system'] }).list(sellerId, { sinceIso: s.createdAt, untilIso: untilOf(s), limit: 100 })
    ]);
    const allInSession = events.filter(e => e.sessionId === sessionId);   // newest first
    const inSession = allInSession.filter(e => oneOf(AUTH_EVENT_TYPES, e.type)).slice(0, 50).reverse();   // newest 50, ascending for display
    // The user agents are compared, never returned (H3): only whether any in-session event's differs from the session's.
    const sessionUa = typeof s.userAgent === 'string' && s.userAgent ? s.userAgent : null;
    const uaChanged = Boolean(sessionUa) && allInSession.some(e => typeof e.userAgent === 'string' && e.userAgent && e.userAgent !== sessionUa);
    return {
      success: true,
      data: {
        session: {
          sessionId, status: oneOf(SESSION_STATUSES, s.status), createdAt: s.createdAt, lastSeenAt: iso(s.lastSeenAt),
          networkType: oneOf(NETWORK_TYPES, s.networkType), country: country(s.geo?.country), riskScore: num(s.riskScore),
          riskBand: oneOf(BANDS, s.riskBand), mfaMethod: oneOf(MFA_METHODS, s.mfaMethod), stepUpSatisfied: s.stepUpSatisfied === true
        },
        device: device ? { trust: oneOf(DEVICE_TRUST, device.trust), loginCount: count(device.loginCount), firstSeen: iso(device.firstSeen) } : null,
        events: inSession.map(e => ({
          type: e.type, ts: iso(e.ts), outcome: oneOf(EVENT_OUTCOMES, e.outcome), country: country(e.geo?.country),
          score: num(e.score?.value), band: oneOf(BANDS, e.score?.band),
          sameDevice: !e.deviceId || !s.deviceId || e.deviceId === s.deviceId
        })),
        changes: journal.filter(j => j.sessionId === sessionId && oneOf(JOURNAL_FIELDS, j.field)).map(j => ({ field: j.field, ts: iso(j.ts) })),
        deviceSwitch: allInSession.some(e => e.deviceId && s.deviceId && e.deviceId !== s.deviceId),
        uaChanged
      }
    };
  };
}
