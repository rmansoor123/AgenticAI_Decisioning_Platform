// backend/agents/core/payment-risk/dispute-event.js
/**
 * The payments.disputes wire format (plan P3 rulings 3, 4): one chargeback per event, keyed by the checkout id. Strict:
 * the PAN guard runs first over every value and key, then the exact key set, canonical instants, a positive whole-cent
 * amount (<= MAX_AMOUNT, USD), a reason code the caller's table knows for that network, and a response window
 * (dueAt - openedAt) of at most MAX_RESPONSE_DAYS of the event's own simulated day length. Domain-neutral.
 */
import { findPanLike } from './pan-guard.js';
import { canonicalInstant, centsOf } from './actions.js';
import { CHECKOUT_ID_RE } from './event-schema.js';
import { CURRENCY } from './vocabulary.js';
import { validDayMs } from './disputes.js';
import { RUN_ID_RE } from '../account-security/event-schema.js';

export const NETWORKS = Object.freeze(['visa', 'mastercard', 'amex', 'jcb']);
export const DISPUTE_EVENT_ID_RE = /^PDE-[A-Za-z0-9-]{1,64}$/;
export const DISPUTE_REF_RE = /^PDR-[A-Za-z0-9-]{1,64}$/;
export const MAX_RESPONSE_DAYS = 60;
export const DISPUTE_EVENT_KEYS = Object.freeze(['schemaVersion', 'eventId', 'disputeRef', 'checkoutId', 'runId', 'simulated', 'network', 'reasonCode', 'amount', 'openedAt', 'dueAt', 'dayMs']);

const fail = (reason) => ({ ok: false, reason });
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v, re) => typeof v === 'string' && re.test(v);

export function normalizeDisputeEvent(value, { isKnownReason } = {}) {
  if (typeof isKnownReason !== 'function') throw new Error('normalizeDisputeEvent needs isKnownReason(network, code)');
  if (!isObj(value)) return fail('not_an_object');
  if (findPanLike(value)) return fail('pan_like_value');
  const keys = Object.keys(value);
  if (keys.length !== DISPUTE_EVENT_KEYS.length || !keys.every(k => DISPUTE_EVENT_KEYS.includes(k))) return fail('unknown_field');
  if (value.schemaVersion !== 1) return fail('schema_version');
  if (value.simulated !== true) return fail('not_simulated');
  if (!str(value.runId, RUN_ID_RE)) return fail('run_id');
  if (!str(value.eventId, DISPUTE_EVENT_ID_RE)) return fail('event_id');
  if (!str(value.disputeRef, DISPUTE_REF_RE)) return fail('dispute_ref');
  if (!str(value.checkoutId, CHECKOUT_ID_RE)) return fail('checkout_id');
  if (!NETWORKS.includes(value.network)) return fail('network');
  if (typeof value.reasonCode !== 'string' || !isKnownReason(value.network, value.reasonCode)) return fail('reason_code');
  const m = value.amount;
  const cents = isObj(m) ? centsOf(m.value) : null;
  if (!isObj(m) || Object.keys(m).length !== 2 || cents === null || Math.abs(cents - m.value * 100) > 1e-6 || m.currency !== CURRENCY) return fail('amount');
  const openedAt = canonicalInstant(value.openedAt);
  if (!openedAt) return fail('opened_at');
  const dueAt = canonicalInstant(value.dueAt);
  if (!dueAt) return fail('due_at');
  if (!validDayMs(value.dayMs)) return fail('day_ms');
  const span = Date.parse(dueAt) - Date.parse(openedAt);
  if (!(span > 0)) return fail('due_before_open');
  if (span > MAX_RESPONSE_DAYS * value.dayMs) return fail('window_too_long');
  return {
    ok: true,
    event: {
      eventId: value.eventId, disputeRef: value.disputeRef, checkoutId: value.checkoutId, runId: value.runId, simulated: true,
      network: value.network, reasonCode: value.reasonCode, amount: m.value, amountCents: cents, currency: CURRENCY, openedAt, dueAt, dayMs: value.dayMs
    }
  };
}
