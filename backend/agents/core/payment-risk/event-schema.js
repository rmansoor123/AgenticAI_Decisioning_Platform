// backend/agents/core/payment-risk/event-schema.js
/** Validates and normalizes checkout and issuer events (plan P1 rulings 3, 6). The PAN guard runs before anything else;
 *  every object has a strict key whitelist (no smuggled raw address or card field). Card and address arrive as keyed
 *  hashes; the raw IP and device fingerprint are returned BESIDE the event (`transient`) so the domain wiring can key
 *  them and run the linkage lookup; they are never inside the returned event. The paying account's wire field is
 *  injected (`accountField`); the core speaks of `accountId` only. */
import { ENTITY_ID_RE, RUN_ID_RE } from '../account-security/event-schema.js';
import { assertField } from '../account-security/fields.js';
import { findPanLike } from './pan-guard.js';
import { hashRe } from './hashing.js';
import { AGENT_REQUEST_REF_RE } from './agent-trust.js';
import { ISSUER_DECISIONS, APPROVAL_CODE, DECLINE_CODES, THREE_DS_OUTCOMES, FAILED_THREE_DS, LIABILITY_SHIFT_OUTCOMES, RESALE_CLASSES, NETWORK_TYPES, CHANNELS, CURRENCY, MAX_AMOUNT } from './vocabulary.js';

export const CHECKOUT_ID_RE = /^CHK-[A-Za-z0-9-]{1,64}$/;
export const CARD_TOKEN_RE = /^ctok_[a-z]{24}$/;
export const CARD_FINGERPRINT_RE = hashRe('card');      // derived from hashing.js (A4): one definition of the hash format
export const ADDRESS_HASH_RE = hashRe('address');
export const DEVICE_FP_RE = /^[A-Za-z0-9_-]{8,128}$/;
export const COUNTRY_RE = /^[A-Z]{2}$/;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
export const IPV4_RE = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);

/** A16: accepts any ISO-8601 UTC instant (seconds required, optional 1-3 fraction digits, Z) and returns the canonical
 *  new Date(x).toISOString() form, or null. Canonical form keeps text ordering of ts correct downstream. */
/** Instant grammar defined once; services/payments re-exports it. Floor of 1970 is enforced in canonTs. */
export const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
function canonTs(v) {
  if (typeof v !== 'string' || !TS_RE.test(v)) return null;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 19) === v.slice(0, 19) && ms >= 0 ? iso : null;   // floor: 1970-01-01 (epoch)   // a rolled-over date (Feb 30 -> Mar 2) is invalid, not corrected
}

/** Ids come from the shared ENTITY_ID_RE grammar, which allows dots and colons; a raw IP must never ride inside an id of
 *  the returned event (R2). Rejects any id containing a dotted quad (unanchored, derived from IPV4_RE) or a ':' (IPv6-shaped). */
const IPV4_ANYWHERE_RE = new RegExp(IPV4_RE.source.replace(/^\^/, '').replace(/\$$/, ''));
export const assertNoAddressShape = (id) => !(IPV4_ANYWHERE_RE.test(String(id)) || String(id).includes(':'));

const fail = (reason) => ({ ok: false, reason });
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const only = (o, keys) => Object.keys(o).every(k => keys.includes(k));
const str = (v, re) => typeof v === 'string' && re.test(v);
const money = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_AMOUNT && Math.abs(Math.round(v * 100) - v * 100) < 1e-6;

function common(value, accountField, extraKeys) {
  if (!isObj(value)) return fail('not_an_object');
  if (findPanLike(value)) return fail('pan_like_value');   // any truthy result, including '<path>#too_deep' (A15)
  if (!only(value, ['schemaVersion', 'eventId', 'checkoutId', 'ts', 'runId', 'simulated', accountField, ...extraKeys])) return fail('unknown_field');
  if (value.schemaVersion !== 1) return fail('schema_version');
  if (value.simulated !== true) return fail('not_simulated');
  if (!str(value.runId, RUN_ID_RE)) return fail('run_id');
  if (!str(value.eventId, ENTITY_ID_RE)) return fail('event_id');
  if (!assertNoAddressShape(value.eventId)) return fail('id_address_shaped');
  if (!str(value.checkoutId, CHECKOUT_ID_RE)) return fail('checkout_id');
  if (!canonTs(value.ts)) return fail('ts');
  if (!str(value[accountField], ENTITY_ID_RE)) return fail('account_id');
  if (!assertNoAddressShape(value[accountField])) return fail('id_address_shaped');
  return null;
}

const CHECKOUT_KEYS = ['account', 'merchantId', 'card', 'device', 'ip', 'network', 'billing', 'shipping', 'amount', 'items', 'channel', 'agentRequestRef'];

export function normalizeCheckoutEvent(value, { accountField = 'accountId' } = {}) {
  assertField(accountField);
  const bad = common(value, accountField, CHECKOUT_KEYS);
  if (bad) return bad;
  const a = value.account;
  if (!isObj(a) || !only(a, ['createdAt', 'country']) || !canonTs(a.createdAt) || canonTs(a.createdAt) > canonTs(value.ts) || !str(a.country, COUNTRY_RE)) return fail('account');
  if (!str(value.merchantId, ENTITY_ID_RE)) return fail('merchant_id');
  if (!assertNoAddressShape(value.merchantId)) return fail('id_address_shaped');
  const c = value.card;
  if (!isObj(c) || !only(c, ['token', 'fingerprint', 'bin', 'last4']) || !str(c.token, CARD_TOKEN_RE) || !str(c.fingerprint, CARD_FINGERPRINT_RE) || !str(c.bin, /^\d{6}$/) || !str(c.last4, /^\d{4}$/)) return fail('card');
  const d = value.device;
  if (!isObj(d) || !only(d, ['fingerprint']) || !str(d.fingerprint, DEVICE_FP_RE)) return fail('device');
  if (!str(value.ip, IPV4_RE)) return fail('ip');
  const n = value.network;
  if (!isObj(n) || !only(n, ['ipCountry', 'networkType']) || !(n.ipCountry === null || str(n.ipCountry, COUNTRY_RE)) || !(n.networkType === null || NETWORK_TYPES.includes(n.networkType))) return fail('network');
  for (const side of ['billing', 'shipping']) {
    const s = value[side];
    if (!isObj(s) || !only(s, ['hash', 'country']) || !str(s.hash, ADDRESS_HASH_RE) || !str(s.country, COUNTRY_RE)) return fail(side);
  }
  const m = value.amount;
  if (!isObj(m) || !only(m, ['value', 'currency']) || !money(m.value) || m.currency !== CURRENCY) return fail('amount');
  const it = value.items;
  if (!isObj(it) || !only(it, ['count', 'resaleClass']) || !Number.isInteger(it.count) || it.count < 1 || it.count > 100 || !RESALE_CLASSES.includes(it.resaleClass)) return fail('items');
  if (!CHANNELS.includes(value.channel)) return fail('channel');
  if (value.agentRequestRef !== undefined && !str(value.agentRequestRef, AGENT_REQUEST_REF_RE)) return fail('agent_request_ref');
  return {
    ok: true,
    event: {
      eventId: value.eventId, checkoutId: value.checkoutId, ts: canonTs(value.ts), runId: value.runId, simulated: true, accountId: value[accountField],
      account: { createdAt: canonTs(a.createdAt), country: a.country }, merchantId: value.merchantId,
      card: { token: c.token, fingerprint: c.fingerprint, bin: c.bin, last4: c.last4 },
      network: { ipCountry: n.ipCountry, networkType: n.networkType },
      billing: { hash: value.billing.hash, country: value.billing.country }, shipping: { hash: value.shipping.hash, country: value.shipping.country },
      amount: m.value, currency: m.currency, items: { count: it.count, resaleClass: it.resaleClass }, channel: value.channel,
      ...(value.agentRequestRef === undefined ? {} : { agentRequestRef: value.agentRequestRef })   // only on a checkout made by an agent
    },
    transient: { ip: value.ip, deviceFingerprint: d.fingerprint }
  };
}

export function normalizeIssuerEvent(value, { accountField = 'accountId' } = {}) {
  assertField(accountField);
  const bad = common(value, accountField, ['decision', 'responseCode', 'threeDS', 'liabilityShift']);
  if (bad) return bad;
  if (!ISSUER_DECISIONS.includes(value.decision)) return fail('decision');
  const t = value.threeDS;
  if (!isObj(t) || !only(t, ['outcome']) || !THREE_DS_OUTCOMES.includes(t.outcome)) return fail('three_ds');
  if (value.decision === 'approved' && value.responseCode !== APPROVAL_CODE) return fail('response_code');
  if (value.decision === 'declined' && !DECLINE_CODES.includes(value.responseCode)) return fail('response_code');
  if (value.decision === 'not_authorized') {
    if (value.responseCode !== null) return fail('response_code');
    if (!FAILED_THREE_DS.includes(t.outcome)) return fail('three_ds');
  }
  if (value.liabilityShift !== LIABILITY_SHIFT_OUTCOMES.includes(t.outcome)) return fail('liability_shift');
  return {
    ok: true,
    event: { eventId: value.eventId, checkoutId: value.checkoutId, ts: canonTs(value.ts), runId: value.runId, simulated: true, accountId: value[accountField], decision: value.decision, responseCode: value.responseCode, threeDS: t.outcome, liabilityShift: value.liabilityShift }
  };
}
