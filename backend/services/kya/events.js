// backend/services/kya/events.js — the two private topics' payloads (plan K1 R8, ruling 16) and the fire-and-forget
// publisher. Payloads are whitelisted to ids, statuses, codes, amounts and run tags: never a principal id or hash, a mandate
// scope, a counterparty, a key id or public key, a nonce, a body or an IP. The keys are whitelisted AND each value must have
// its key's shape (an id of that grammar, a code, a safe integer), else it is left out and counted. The publisher applies the
// same rules again and refuses a payload with an unlisted key or without its identity. A failed or skipped publish never
// fails the request (counted; the first failure per topic and code is logged, code only).
import { REASON_CODE_RE, TRUST_RESULTS } from '../../agents/core/agent-identity/reason-codes.js';
import {
  KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, safeErrorCode, RUN_ID_RE, TS_RE, CURRENCIES, OPERATOR_ID_RE, AGENT_ID_RE, KEY_REF_RE,
  CREDENTIAL_ID_RE, MANDATE_ID_RE, REQUEST_ID_RE, RESERVATION_ID_RE, EVENT_ID_RE
} from './constants.js';
import { newEventId } from './ids.js';

export const REGISTRY_EVENT_TYPES = Object.freeze([
  'operator.applied', 'operator.activated', 'operator.restricted', 'operator.suspended', 'operator.reinstated',
  'agent.registered', 'key.registered', 'key.rotated', 'key.revoked', 'credential.enrolled', 'mandate.created', 'mandate.revoked'
]);
export const REGISTRY_EVENT_KEYS = Object.freeze(['v', 'eventId', 'type', 'ts', 'operatorId', 'agentId', 'keyRef', 'credentialId', 'mandateId', 'status', 'codes', 'runId', 'simulated']);
export const REQUEST_EVENT_KEYS = Object.freeze(['v', 'requestId', 'ts', 'route', 'verdict', 'codes', 'operatorId', 'agentId', 'mandateId', 'reservationId', 'amountCents', 'currency', 'runId', 'simulated']);
const text = (re) => (v) => typeof v === 'string' && re.test(v);
const orNull = (ok) => (v) => v === null || ok(v);
const WORD = text(/^[a-z][a-z_]{0,31}$/);
/** One rule per event key except `codes` (filtered element by element) and `v` / `type` (set here). */
const VALUE_OK = Object.freeze({
  eventId: text(EVENT_ID_RE), ts: text(TS_RE), route: WORD, status: orNull(WORD), verdict: (v) => TRUST_RESULTS.includes(v),
  requestId: text(REQUEST_ID_RE), operatorId: orNull(text(OPERATOR_ID_RE)), agentId: orNull(text(AGENT_ID_RE)),
  keyRef: orNull(text(KEY_REF_RE)), credentialId: orNull(text(CREDENTIAL_ID_RE)), mandateId: orNull(text(MANDATE_ID_RE)),
  reservationId: orNull(text(RESERVATION_ID_RE)),
  amountCents: (v) => Number.isSafeInteger(v) && v >= 0, currency: (v) => CURRENCIES.includes(v),
  runId: orNull(text(RUN_ID_RE)), simulated: (v) => typeof v === 'boolean'
});
/** The listed keys of `o` that have their shape, over `fixed`; `dropped` counts the values and codes left out. */
function pick(keys, o, fixed) {
  const out = { ...fixed };
  let dropped = 0;
  for (const k of keys) {
    if (Object.hasOwn(fixed, k) || o[k] === undefined) continue;
    if (k === 'codes' && Array.isArray(o.codes)) {
      out.codes = o.codes.filter(text(REASON_CODE_RE));
      dropped += o.codes.length - out.codes.length;
    } else if (Object.hasOwn(VALUE_OK, k) && VALUE_OK[k](o[k])) out[k] = o[k];
    else dropped++;
  }
  return { out, dropped };
}
/** What a builder left out, per built event, so the publisher can count it without the payload carrying it. */
const DROPPED = new WeakMap();
function built({ out, dropped }) {
  DROPPED.set(out, dropped);
  return out;
}

export function registryEvent(fields) {
  if (!REGISTRY_EVENT_TYPES.includes(fields.type)) throw Object.assign(new Error('registry_event_type_unknown'), { code: 'registry_event_type_unknown' });
  const { runId = null, simulated = false } = fields;
  return built(pick(REGISTRY_EVENT_KEYS, { ...fields, runId, simulated, eventId: newEventId() }, { v: 1, type: fields.type }));
}
export const requestEvent = (row, extra = {}) => built(pick(REQUEST_EVENT_KEYS, { ...row, ...extra }, { v: 1 }));

/** For a consumer: does every value of `e` keep its key's rule? True for everything the publisher sends. */
const wellFormed = (keys, e, fixed) => e.v === 1 && pick(keys, e, fixed).dropped === 0;
export const isRequestEvent = (e) => VALUE_OK.requestId(e.requestId) && VALUE_OK.verdict(e.verdict) && wellFormed(REQUEST_EVENT_KEYS, e, { v: 1 });
export const isRegistryEvent = (e) => REGISTRY_EVENT_TYPES.includes(e.type) && wellFormed(REGISTRY_EVENT_KEYS, e, { v: 1, type: e.type });

export class KyaPublisher {
  constructor({ getStreaming = null, log = (m) => console.warn(m) } = {}) {
    Object.assign(this, { getStreaming, log });
    this.stats = { published: 0, failed: 0, skipped: 0, dropped: 0, lastFailureCode: null };
    this.logged = new Set();
  }
  _fail(topic, code) {
    this.stats.failed++;
    this.stats.lastFailureCode = code;
    if (this.logged.has(`${topic} ${code}`)) return;
    this.logged.add(`${topic} ${code}`);
    this.log(`[kya] publish failed: topic=${topic} code=${code}`);
  }
  /** The payload as it may leave: refused (counted) with an unlisted key or no identity, else the value rules applied again. */
  _checked(topic, e, keys, identityCode, fixed) {
    if (e === null || typeof e !== 'object') return this._fail(topic, 'event_invalid');
    if (Object.keys(e).some(k => !keys.includes(k))) return this._fail(topic, 'event_key_unknown');
    if (identityCode) return this._fail(topic, identityCode);
    const { out, dropped } = pick(keys, e, fixed);
    this.stats.dropped += dropped + (DROPPED.get(e) ?? 0);
    return out;
  }
  _send(topic, key, value) {
    const failed = (err) => this._fail(topic, safeErrorCode(err));
    let s;
    try { s = this.getStreaming?.() ?? null; } catch (err) { failed(err); return; }
    if (!s || typeof s.produce !== 'function') { this.stats.skipped++; return; }
    Promise.resolve().then(() => s.produce(topic, key, value)).then(() => { this.stats.published++; }, failed);
  }
  publishRegistry(e) {
    const known = REGISTRY_EVENT_TYPES.includes(e?.type);
    const out = this._checked(KYA_REGISTRY_TOPIC, e, REGISTRY_EVENT_KEYS, known ? null : 'registry_event_type_unknown', { v: 1, type: e?.type });
    if (out) this._send(KYA_REGISTRY_TOPIC, out.operatorId || out.agentId || 'kya', out);
  }
  publishRequest(e) {
    const known = VALUE_OK.requestId(e?.requestId) && VALUE_OK.verdict(e?.verdict);
    const out = this._checked(KYA_REQUESTS_TOPIC, e, REQUEST_EVENT_KEYS, known ? null : 'event_identity_invalid', { v: 1 });
    if (out) this._send(KYA_REQUESTS_TOPIC, out.agentId || out.operatorId || 'kya', out);
  }
  status() { return { ...this.stats }; }
}
