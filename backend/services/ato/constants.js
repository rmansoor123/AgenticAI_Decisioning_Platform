// backend/services/ato/constants.js — seller-domain constants for the ATO module (plan ATO-1 rulings 5, 6, 13, 18).
// Derived from the streaming privacy guard's own constant (review T7 I1): the topic ATO produces/consumes is, by
// construction, the topic the engines never bridge to the WebSocket bus.
export { AUTH_EVENTS_TOPIC as AUTH_TOPIC } from '../../streaming/private-topics.js';
export const INGESTION_GROUP = 'ato-ingestion';          // Kafka group id ato-ingestion-auth-events (streaming engine suffix)
export const ACCOUNT_FIELD = 'sellerId';
export const JOURNAL_ACTORS = Object.freeze(['seller', 'analyst', 'system']);
// F5: the id grammars live once in the core validator; the seller wiring re-exports them.
export { RUN_ID_RE, ENTITY_ID_RE as SELLER_ID_RE } from '../../agents/core/account-security/event-schema.js';
export const DEFAULT_WORLD_SEED = 20261212;
// The optional simulator schedule's floor (R10): boot clamps ATO_SIMULATOR_INTERVAL_MS to it without importing the
// simulator (label wall: boot is a detection entry point); simulator/scheduler.js re-exports it as MIN_INTERVAL_MS.
export const SCHEDULER_MIN_INTERVAL_MS = 1_800_000;
// A code-only label for an error (never its message: no PII, no secrets). Lives here, not in ingestion.js, so boot, the
// API and the scheduler can use it without statically loading the scoring config (m8).
export { errorCode } from '../../agents/core/account-security/fields.js';   // F5: one definition (core), re-exported
export const EVALUATE_EVENT_PREFIX = 'AEV-EVAL-';   // events written by POST /api/ato/evaluate (Task 10); the reviewer skips them
// Final fix m1/m2 (ruling m4 / F5): shared values and helpers defined once here (no config loads), imported elsewhere.
/** The action outcomes of an ATO action record. */
export const OUTCOMES = Object.freeze(['would_have', 'flagged', 'case_opened', 'applied']);
/** The case type of executor cases (admin-gated in the case queue). */
export const ACCOUNT_SECURITY_CASE_TYPE = 'account_security';
/** D-m3: the code and timestamp grammars of every whitelisted open view (api.js status and benchmark reports), defined once. */
export const CODE_RE = /^[A-Za-z0-9_:.-]{1,80}$/;
export const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
/** A reviewer verdict / agent decision action code (upper case, as the agent's decision actions are). */
export const VERDICT_CODE_RE = /^[A-Z_]{1,20}$/;
/** Freezes an object graph in place (loaded configs). */
export const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };

// ATO-3 (plan ATO-3 rulings 2, 12, 16; F5): recovery constants, defined once and imported everywhere else.
/** Recovery cases are account_security cases with this checkpoint (and caseKind). */
export const RECOVERY_CHECKPOINT = 'ATO_RECOVERY';
/** The label source of analyst recovery outcomes (promotion evidence; never 'appeal', so AutoDemoter reads them). */
export const RECOVERY_LABEL_SOURCE = 'ato_recovery';
/** The marker ingestion writes on an event blocked while the account is RECOVERING. */
export const RECOVERING_BLOCK = 'account_recovering';
/** Auth event types blocked (no journal entry, no identity change, never paid) while the account is RECOVERING. */
export const BLOCKED_WHILE_RECOVERING = Object.freeze(['EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET', 'BANK_CHANGED', 'PASSWORD_RESET_COMPLETED', 'PAYOUT_REQUESTED']);

/** F5 (final fix Minor 9): shared helpers, defined once. A device / id shortened to 12 characters for admin views. */
export const shortId = (id) => (id ? String(id).slice(0, 12) : null);
/** A recovery case: an account_security case on the ATO_RECOVERY checkpoint (the recovery store and the case queue). */
export const isRecoveryCase = (c) => c?.type === ACCOUNT_SECURITY_CASE_TYPE && c?.checkpoint === RECOVERY_CHECKPOINT;
/** Newest createdAt first, then the id descending (stable order for listings keyed by `idKey`). */
export const byCreatedDesc = (idKey) => (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b[idKey]).localeCompare(String(a[idKey]));

// ATO-4 (plan rulings 14, 22; F5): campaign ids have their own prefix, never the simulator's CMP- vocabulary.
export const CAMPAIGN_ID_PREFIX = 'ACX-';
export const CAMPAIGN_ID_RE = /^ACX-[0-9A-F]{12}$/;
export const CAMPAIGN_STATUSES = Object.freeze(['ACTIVE', 'CLOSED']);

/** The fail-safe kill-switch reading (F5, final fix minor 3), defined once: true (everything forced to shadow) when the
 *  controls are missing (null / undefined: safety not bootstrapped or not wired), have no isKillSwitchOn, throw, or report
 *  anything but an explicit false. The executor and the governance model card both read it. */
export function killSwitchOn(controls) {
  try { return typeof controls?.isKillSwitchOn !== 'function' || controls.isKillSwitchOn() !== false; } catch { return true; }
}
