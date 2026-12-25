// backend/services/kya/behaviour/stores.js — the three K3 tables behind KyaStore (plan K3 Task 1): a row is written with exactly
// its table's fields, and every field and sub-field is allowed by its shape (id format, closed vocabulary, keyed hash of its
// own kind, bounded number); anything else refuses the row with field_invalid, a code only, never the refused value. A second
// net refuses any string or object key that looks like a raw identity value.
import { KyaStore } from '../stores.js';
import { STORE_TIMEOUT_MS } from '../timeouts.js';
import { KYA_K3_TABLES } from '../k3-tables.js';
import {
  ID_PREFIXES, OPERATOR_ID_RE, AGENT_ID_RE, KEY_REF_RE, REQUEST_ID_RE, AGENT_CHECKOUT_ID_RE, SIM_RUN_ID_RE
} from '../constants.js';
import { isBool, isTime, isVersion, listOf, matches, numberIn, objectOf, oneOf, recordOf, wholeUpTo } from '../shapes.js';
import { HASH_KINDS, HASH_BODY_RE_SOURCE } from '../../../agents/core/agent-identity/hashing.js';
import { LETTER_ID_BODY, letterIdRe } from '../../../agents/core/agent-identity/ids.js';
import { FAMILIES, behaviourFeatures } from '../../../agents/core/agent-identity/behaviour-features.js';
import { REPUTATION_CODES } from '../../../agents/core/agent-identity/reputation.js';
import { ENFORCING_MODES } from '../../../agents/core/safety/constants.js';
import {
  K3_ID_PREFIXES, KEY_FIELD_KINDS, INFRA_LINK_KINDS, BEHAVIOUR_STATUSES, MODEL_STATUSES, MODEL_BANDS, DECISION_ACTIONS,
  CAMPAIGN_STATUSES, CAMPAIGN_CLOSED_REASONS, BEHAVIOUR_CODES, DECISION_REASONS, REPUTATION_SOURCE_TYPES
} from './constants.js';

export const K3_STORE_FIELDS = Object.freeze({
  kya_behaviour: [
    'behaviourId', 'requestId', 'checkoutId', 'ts', 'operatorId', 'agentId', 'keyRef',
    'principalKey', 'instrumentKey', 'deviceKey', 'destinationKey', 'issuerRangeKey', 'promoKey', 'counterpartyKey',
    'amountCents', 'units', 'resale', 'principalNew', 'features', 'families', 'operatorReputation', 'codes', 'featuresVersion', 'status',
    'model', 'farmId', 'decision', 'runId', 'simulated'
  ],
  kya_campaigns: [
    'campaignId', 'status', 'operatorId', 'agentIds', 'members', 'infrastructure', 'families', 'evidence',
    'crossOperatorLinks', 'checkoutCount', 'firstSeenAt', 'lastSeenAt', 'closedReason', 'supersededBy', 'originId', 'pastMembers', 'membersCut', 'charged', 'owedUntil', 'version', 'keyId',
    'runIds', 'runId', 'simulated'
  ],
  kya_reputation_events: [
    'eventId', 'operatorId', 'ts', 'code', 'weight', 'sourceType', 'sourceId', 'version', 'runId', 'simulated'
  ]
});
/** The field of a row that holds its primary key. */
export const K3_ID_FIELD = Object.freeze({ kya_behaviour: 'behaviourId', kya_campaigns: 'campaignId', kya_reputation_events: 'eventId' });

const keyRe = (kind) => new RegExp(`^${HASH_KINDS[kind]}${HASH_BODY_RE_SOURCE}$`);
const isBehaviourId = matches(letterIdRe(K3_ID_PREFIXES.behaviour));
const isFarmId = matches(letterIdRe(K3_ID_PREFIXES.campaign));
const isOperatorId = matches(OPERATOR_ID_RE);
const isAgentId = matches(AGENT_ID_RE);
/** A simulator run or an offline evaluation run (a live row has none). */
const isRunId = (v) => matches(SIM_RUN_ID_RE)(v) || matches(/^KEVAL-\d{1,4}$/)(v);
/** What a reputation event can point at: any KYA id, a KYA risk event, or a Payments dispute (its format restated: KYA does
 *  not import Payments). */
const SOURCE_PREFIXES = [...Object.values(ID_PREFIXES), ...Object.values(K3_ID_PREFIXES), 'CHK-'].map(p => p.slice(0, -1));
const isSourceId = matches(new RegExp(`^((${SOURCE_PREFIXES.join('|')})-${LETTER_ID_BODY}|RE-KYA-${LETTER_ID_BODY}|PDS-[a-p]{20})$`));
/** The names behaviourFeatures answers with: the model's features and the counts only the families use. */
const RAW_IDS = Object.keys(behaviourFeatures().raw);
const MAX_VALUE = 1e9;
const isCount = wholeUpTo(MAX_VALUE);
/** Ten digits at most: below any card number. */
const isAmount = wholeUpTo(9999999999);
const isShare = numberIn(0, 1);
const featureValues = (ids) => recordOf(ids, numberIn(-MAX_VALUE, MAX_VALUE));
const isInfraEntry = (v) => objectOf({ kind: oneOf(INFRA_LINK_KINDS), key: matches(/^[a-z]+_[a-p]+$/) })(v)
  && typeof v.kind === 'string' && typeof v.key === 'string' && keyRe(v.kind).test(v.key);

/** Per field; a field not named here is a key field (below) or one KyaStore checks itself (simulated). null is always allowed. */
const SHAPES = Object.freeze({
  kya_behaviour: {
    behaviourId: isBehaviourId, requestId: matches(REQUEST_ID_RE), checkoutId: matches(AGENT_CHECKOUT_ID_RE), ts: isTime,
    operatorId: isOperatorId, agentId: isAgentId, keyRef: matches(KEY_REF_RE), amountCents: isAmount, units: wholeUpTo(100000),
    resale: isBool, principalNew: isBool, features: featureValues(RAW_IDS), families: recordOf(FAMILIES, objectOf({ value: isShare, met: isBool, groupUnknown: isBool })),
    operatorReputation: isShare, codes: listOf(oneOf(BEHAVIOUR_CODES)), featuresVersion: isVersion, status: oneOf(BEHAVIOUR_STATUSES),
    model: objectOf({ status: oneOf(MODEL_STATUSES), score: isShare, band: oneOf(MODEL_BANDS), version: isVersion }),
    farmId: isFarmId,
    decision: objectOf({ base: oneOf(DECISION_ACTIONS), would: oneOf(DECISION_ACTIONS), raised: isBool, mode: oneOf(ENFORCING_MODES), reasons: listOf(oneOf(DECISION_REASONS)) }),
    runId: isRunId
  },
  kya_campaigns: {
    campaignId: isFarmId, status: oneOf(CAMPAIGN_STATUSES), operatorId: isOperatorId, agentIds: listOf(isAgentId),
    members: listOf(matches(keyRe('principal'))), infrastructure: listOf(isInfraEntry), families: listOf(oneOf(FAMILIES)),
    evidence: objectOf({ memberCount: isCount, families: recordOf(FAMILIES, objectOf({ pattern: wholeUpTo(99), values: featureValues(RAW_IDS) })), features: featureValues(RAW_IDS) }),
    crossOperatorLinks: isCount, checkoutCount: isCount, firstSeenAt: isTime, lastSeenAt: isTime,
    closedReason: oneOf(CAMPAIGN_CLOSED_REASONS), supersededBy: isFarmId, originId: isFarmId, pastMembers: listOf(matches(keyRe('principal'))), membersCut: isBool, charged: isBool, owedUntil: isTime, version: isVersion, keyId: matches(/^[0-9a-f]{8}$/),
    runIds: listOf(isRunId), runId: isRunId
  },
  kya_reputation_events: {
    eventId: matches(letterIdRe(K3_ID_PREFIXES.reputationEvent)), operatorId: isOperatorId, ts: isTime,
    code: oneOf(Object.keys(REPUTATION_CODES)), weight: numberIn(0, 100), sourceType: oneOf(REPUTATION_SOURCE_TYPES), sourceId: isSourceId,
    version: isVersion, runId: isRunId
  }
});
const KEY_SHAPES = Object.fromEntries(Object.entries(KEY_FIELD_KINDS).map(([field, kind]) => [field, matches(keyRe(kind))]));

/** Card, device, address, IP and promo values as they arrive (or as Payments hashes them), a principal id, a run of digits as
 *  long as a card number, an IPv4 address. */
const RAW_RE = /(?<![A-Za-z])(cfp|ctok|dv|dvk|adr|ipk|prm)_|BYR-|\d{13,}|(?<![\d.])(\d{1,3}\.){3}\d{1,3}(?![\d.])/;

const refuse = () => { throw Object.assign(new Error('field_invalid'), { code: 'field_invalid' }); };
function noRawValue(v) {
  if (typeof v === 'string') { if (RAW_RE.test(v)) refuse(); return; }
  if (v === null || typeof v !== 'object') return;
  for (const [k, inner] of Object.entries(v)) { noRawValue(k); noRawValue(inner); }
}
function checkRow(table, row) {
  for (const [field, value] of Object.entries(row)) {
    const shape = SHAPES[table][field] ?? (table === 'kya_behaviour' ? KEY_SHAPES[field] : undefined);
    if (value !== null && field !== 'simulated' && !shape?.(value)) refuse();
  }
  // ruling S8: a farm belongs to one run, and says so the same way twice
  if (table === 'kya_campaigns' && row.runIds && (row.runIds.length > 1 || (row.runIds[0] ?? null) !== (row.runId ?? null))) refuse();
  noRawValue(row);
}

export function createBehaviourStores(getDb, { readTimeoutMs = STORE_TIMEOUT_MS } = {}) {
  const s = (table) => new KyaStore({
    getDb, table, readTimeoutMs,
    spec: { pk: KYA_K3_TABLES[table], idField: K3_ID_FIELD[table], fields: K3_STORE_FIELDS[table], check: (row) => checkRow(table, row) }
  });
  return Object.freeze({ behaviour: s('kya_behaviour'), campaigns: s('kya_campaigns'), reputationEvents: s('kya_reputation_events') });
}
