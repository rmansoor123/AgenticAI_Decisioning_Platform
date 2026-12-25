// backend/services/kya/behaviour/stores.js — the three K3 tables behind KyaStore (plan K3 Task 1): a row is written with exactly
// its table's fields, and it is refused (field_invalid) if a key field holds anything but its own keyed hash, or if any
// string or object key of it, however deep, looks like a raw identity value. A code only: never the refused value.
import { KyaStore } from '../stores.js';
import { STORE_TIMEOUT_MS } from '../timeouts.js';
import { KYA_K3_TABLES } from '../k3-tables.js';
import { HASH_KINDS, HASH_BODY_RE_SOURCE } from '../../../agents/core/agent-identity/hashing.js';
import { RUN_ID_RE } from '../../../agents/core/account-security/event-schema.js';
import { KEY_FIELD_KINDS } from './constants.js';

export const K3_STORE_FIELDS = Object.freeze({
  kya_behaviour: ['behaviourId', 'requestId', 'checkoutId', 'ts', 'operatorId', 'agentId', 'keyRef', 'principalKey', 'instrumentKey', 'deviceKey', 'destinationKey', 'issuerRangeKey', 'promoKey', 'counterpartyKey', 'amountCents', 'units', 'resale', 'principalNew', 'features', 'families', 'codes', 'featuresVersion', 'status', 'model', 'farmId', 'decision', 'runId', 'simulated'],
  kya_campaigns: ['campaignId', 'status', 'operatorId', 'agentIds', 'members', 'infrastructure', 'families', 'evidence', 'crossOperatorLinks', 'checkoutCount', 'firstSeenAt', 'lastSeenAt', 'closedReason', 'supersededBy', 'version', 'keyId', 'runIds', 'runId', 'simulated'],
  kya_reputation_events: ['eventId', 'operatorId', 'ts', 'code', 'weight', 'sourceType', 'sourceId', 'version', 'runId', 'simulated']
});
/** The field of a row that holds its primary key. */
export const K3_ID_FIELD = Object.freeze({ kya_behaviour: 'behaviourId', kya_campaigns: 'campaignId', kya_reputation_events: 'eventId' });

const keyRe = (kind) => new RegExp(`^${HASH_KINDS[kind]}${HASH_BODY_RE_SOURCE}$`);
const KEY_FIELD_RES = Object.entries(KEY_FIELD_KINDS).map(([field, kind]) => [field, keyRe(kind)]);
const PRINCIPAL_RE = keyRe('principal');
const INFRA_RES = Object.values(KEY_FIELD_KINDS).filter(kind => kind !== 'principal').map(keyRe);
/** Card, device, address, IP and promo values as they arrive (or as Payments hashes them), a principal id, a run of digits as
 *  long as a card number, an IPv4 address. */
const RAW_RE = /(?<![A-Za-z])(cfp|ctok|dv|dvk|adr|ipk|prm)_|BYR-|\d{13,}|(?<![\d.])(\d{1,3}\.){3}\d{1,3}(?![\d.])/;

const refuse = () => { throw Object.assign(new Error('field_invalid'), { code: 'field_invalid' }); };
const list = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : refuse());
function noRawValue(v) {
  if (typeof v === 'string') { if (RAW_RE.test(v)) refuse(); return; }
  if (v === null || typeof v !== 'object') return;
  for (const [k, inner] of Object.entries(v)) { noRawValue(k); noRawValue(inner); }
}
function checkRow(row) {
  for (const [field, re] of KEY_FIELD_RES) if (row[field] !== undefined && row[field] !== null && !(typeof row[field] === 'string' && re.test(row[field]))) refuse();
  if (!list(row.members).every(m => typeof m === 'string' && PRINCIPAL_RE.test(m))) refuse();
  // an entry is a key, or { kind, key }
  if (!list(row.infrastructure).every(i => { const key = typeof i === 'string' ? i : i?.key; return typeof key === 'string' && INFRA_RES.some(re => re.test(key)); })) refuse();
  if (!list(row.runIds).every(r => typeof r === 'string' && RUN_ID_RE.test(r))) refuse();
  noRawValue(row);
}

export function createBehaviourStores(getDb, { readTimeoutMs = STORE_TIMEOUT_MS } = {}) {
  const s = (table) => new KyaStore({ getDb, table, readTimeoutMs, spec: { pk: KYA_K3_TABLES[table], idField: K3_ID_FIELD[table], fields: K3_STORE_FIELDS[table], check: checkRow } });
  return Object.freeze({ behaviour: s('kya_behaviour'), campaigns: s('kya_campaigns'), reputationEvents: s('kya_reputation_events') });
}
