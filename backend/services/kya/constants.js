// backend/services/kya/constants.js — KYA wiring constants, defined once (plan K1 Global Constraints F5). Topics derive from
// the streaming privacy guard; id grammars and codes come from the cores; nothing here is imported from Payments (ruling 2).
import { letterIdRe } from '../../agents/core/agent-identity/ids.js';
export { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC } from '../../streaming/private-topics.js';
export { RUN_ID_RE } from '../../agents/core/account-security/event-schema.js';
import { errorCode } from '../../agents/core/account-security/fields.js';
import { CODE_RE, TS_RE } from '../ato/constants.js';
export { errorCode, CODE_RE, TS_RE };
/** errorCode for a status or a log line: a `code` that is not shaped like one may hold a value, so it becomes 'error'. */
export const safeErrorCode = (err) => { const code = errorCode(err); return CODE_RE.test(code) ? code : 'error'; };

export const ID_PREFIXES = Object.freeze({
  operator: 'KOP-', agent: 'KAG-', key: 'KKY-', credential: 'KPC-', mandate: 'KMD-', request: 'KRQ-', reservation: 'KRS-', event: 'KEV-',
  verification: 'KVR-', action: 'KAC-', page: 'KPG-'
});
export const OPERATOR_ID_RE = letterIdRe(ID_PREFIXES.operator);
export const AGENT_ID_RE = letterIdRe(ID_PREFIXES.agent);
export const KEY_REF_RE = letterIdRe(ID_PREFIXES.key);
export const CREDENTIAL_ID_RE = letterIdRe(ID_PREFIXES.credential);
export const MANDATE_ID_RE = letterIdRe(ID_PREFIXES.mandate);
export const REQUEST_ID_RE = letterIdRe(ID_PREFIXES.request);
export const RESERVATION_ID_RE = letterIdRe(ID_PREFIXES.reservation);
export const EVENT_ID_RE = letterIdRe(ID_PREFIXES.event);
export const VERIFICATION_ID_RE = letterIdRe(ID_PREFIXES.verification);
export const ACTION_ID_RE = letterIdRe(ID_PREFIXES.action);
export const PAGE_ID_RE = letterIdRe(ID_PREFIXES.page);
/** An agent checkout's id is its request's id under this prefix (plan K2 ruling 2, ids.js). Not a KYA prefix: Payments' own ids share it. */
export const AGENT_CHECKOUT_PREFIX = 'CHK-';
export const AGENT_CHECKOUT_ID_RE = letterIdRe(AGENT_CHECKOUT_PREFIX);
/** The only currency Payments takes (plan K2 ruling 18). */
export const PAYMENTS_CURRENCY = 'USD';
/** The domain of KYA's risk events. */
export const RISK_EVENT_DOMAIN = 'kya';

export const INGRESS_BASE = '/api/kya/agent';
export const MONITOR_GROUP = 'kya-ingestion';       // KafkaJS groups kya-ingestion-kya-requests / kya-ingestion-kya-registry
export const SIM_RUN_PREFIX = 'KSIM-';
export const SIM_RUN_ID_RE = /^KSIM-\d{1,4}_\d{8}T\d{4}$/;
/** The simulator's run tag: read only where KYA_SIM_RUN_TAGS is `true` (ingress.js: it is unsigned, so any caller can send it),
 *  and only for rows that have no registry entity to inherit a run from. */
export const SIM_RUN_HEADER = 'x-kya-sim-run';

export const OPERATOR_STATUSES = Object.freeze(['pending', 'active', 'restricted', 'suspended']);
export const AGENT_STATUSES = Object.freeze(['active', 'retired']);
export const CREDENTIAL_STATUSES = Object.freeze(['active', 'revoked']);
export const MANDATE_STATUSES = Object.freeze(['active', 'revoked']);
export const CURRENCIES = Object.freeze(['EUR', 'GBP', 'USD']);
export const CATEGORIES = Object.freeze(['books', 'digital_goods', 'electronics', 'fashion', 'gift_cards', 'grocery', 'home', 'tickets', 'toys']);
/** The optional promo code of an agent checkout (plan K3 R11). Only its keyed hash is stored. */
export const PROMO_CODE_RE = /^prm_[a-z]{16}$/;
export const AGENT_PURPOSES = Object.freeze(['gift_shopping', 'price_tracking', 'reordering', 'shopping']);
/** Analyst reasons (codes only, stored on the row and the audit entry). */
export const ANALYST_REASONS = Object.freeze(['kyb_verified', 'kyb_override_documented', 'abuse_reports', 'verification_failures', 'key_compromise_suspected', 'sanctions_review', 'business_closed', 'appeal_upheld', 'other_documented']);
export const OPERATOR_REVOKE_REASONS = Object.freeze(['key_compromised', 'key_retired', 'agent_retired', 'other']);
/** Plan K1 ruling 11: a first approval waits this long for its second reviewer. */
export const SECOND_REVIEW_TTL_MS = 24 * 3600 * 1000;
export const KYA_AUDIT_TYPES = Object.freeze({
  approvalRecorded: 'kya.operator_approval_recorded', activated: 'kya.operator_activated', restricted: 'kya.operator_restricted',
  suspended: 'kya.operator_suspended', reinstated: 'kya.operator_reinstated', keyRevoked: 'kya.key_revoked',
  liabilityApprovalRecorded: 'kya.liability_approval_recorded', liabilityConfirmed: 'kya.liability_confirmed', liabilityReopened: 'kya.liability_reopened',
  liabilityRecovered: 'kya.liability_recovered', recoveryReversed: 'kya.recovery_reversed', reserveDeposited: 'kya.reserve_deposited'
});
