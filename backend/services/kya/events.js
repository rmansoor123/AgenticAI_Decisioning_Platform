// backend/services/kya/events.js — the two private topics' payloads (plan K1 R8, ruling 16) and the fire-and-forget
// publisher. Payloads are whitelisted to ids, statuses, codes, amounts and run tags: never a principal id or hash, a mandate
// scope, a counterparty, a key id or public key, a nonce, a body or an IP. The keys are whitelisted AND each value must have
// its key's shape (an id of that grammar, a code, a safe integer), else it is left out. A failed or skipped publish never fails the
// request (counted by code).
import { REASON_CODE_RE, TRUST_RESULTS } from '../../agents/core/agent-identity/reason-codes.js';
import { letterIdRe } from '../../agents/core/agent-identity/ids.js';
import {
  KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, errorCode, RUN_ID_RE, TS_RE, ID_PREFIXES, OPERATOR_ID_RE, AGENT_ID_RE, KEY_REF_RE,
  CREDENTIAL_ID_RE, MANDATE_ID_RE, REQUEST_ID_RE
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
/** One rule per event key except `codes` (filtered element by element) and `v` / `eventId` / `type` (set here). */
const VALUE_OK = Object.freeze({
  ts: text(TS_RE), route: WORD, status: orNull(WORD), verdict: (v) => TRUST_RESULTS.includes(v),
  requestId: text(REQUEST_ID_RE), operatorId: orNull(text(OPERATOR_ID_RE)), agentId: orNull(text(AGENT_ID_RE)),
  keyRef: orNull(text(KEY_REF_RE)), credentialId: orNull(text(CREDENTIAL_ID_RE)), mandateId: orNull(text(MANDATE_ID_RE)),
  reservationId: orNull(text(letterIdRe(ID_PREFIXES.reservation))),
  amountCents: (v) => Number.isSafeInteger(v) && v >= 0, currency: text(/^[A-Z]{3}$/),
  runId: orNull(text(RUN_ID_RE)), simulated: (v) => typeof v === 'boolean'
});
function pick(keys, o, fixed) {
  const out = { ...fixed };
  for (const k of keys) {
    if (Object.hasOwn(fixed, k)) continue;
    if (k === 'codes') { if (Array.isArray(o.codes)) out.codes = o.codes.filter(text(REASON_CODE_RE)); }
    else if (Object.hasOwn(VALUE_OK, k) && VALUE_OK[k](o[k])) out[k] = o[k];
  }
  return out;
}

export function registryEvent(fields) {
  if (!REGISTRY_EVENT_TYPES.includes(fields.type)) throw Object.assign(new Error('registry_event_type_unknown'), { code: 'registry_event_type_unknown' });
  const { runId = null, simulated = false } = fields;
  return pick(REGISTRY_EVENT_KEYS, { ...fields, runId, simulated }, { v: 1, eventId: newEventId(), type: fields.type });
}
export const requestEvent = (row, extra = {}) => pick(REQUEST_EVENT_KEYS, { ...row, ...extra }, { v: 1 });

export class KyaPublisher {
  constructor({ getStreaming = null, log = (m) => console.warn(m) } = {}) {
    Object.assign(this, { getStreaming, log });
    this.stats = { published: 0, failed: 0, skipped: 0, lastFailureCode: null };
  }
  _send(topic, key, value) {
    const failed = (err) => { this.stats.failed++; this.stats.lastFailureCode = errorCode(err); };
    let s;
    try { s = this.getStreaming?.() ?? null; } catch (err) { failed(err); return; }
    if (!s || typeof s.produce !== 'function') { this.stats.skipped++; return; }
    Promise.resolve().then(() => s.produce(topic, key, value)).then(() => { this.stats.published++; }, failed);
  }
  publishRegistry(e) { this._send(KYA_REGISTRY_TOPIC, e.operatorId || e.agentId || 'kya', e); }
  publishRequest(e) { this._send(KYA_REQUESTS_TOPIC, e.agentId || e.operatorId || 'kya', e); }
  status() { return { ...this.stats }; }
}
