// backend/agents/core/payment-risk/disputes.js
/**
 * The dispute lifecycle (spec §7; plan P3 rulings 3, 4): a pure state machine with deadlines. Domain-neutral: no I/O and
 * no wall clock (callers pass nowMs). `received` is the intake state (the disputed order is not stored yet); the spec's
 * lifecycle opened -> evidence_due -> submitted -> won | lost, plus accepted, starts at `opened`. Every transition names
 * the only actor allowed to make it: submission and acceptance are analyst-only, never automatic; deadlines and decisions
 * are system-only. Deadlines use the dispute's own simulated day length (dayMs; 86,400,000 = real time).
 */
import { canonicalInstant } from './actions.js';

export const DISPUTE_STATES = Object.freeze(['received', 'opened', 'evidence_due', 'submitted', 'won', 'lost', 'accepted']);
export const TERMINAL_STATES = Object.freeze(['won', 'lost', 'accepted']);
/** States in which the response deadline runs (a submitted dispute answered in time). */
export const DEADLINE_STATES = Object.freeze(['opened', 'evidence_due']);
export const REASON_CATEGORIES = Object.freeze(['fraud', 'not_received', 'not_as_described', 'credit_not_processed']);

const move = (from, to, actor) => Object.freeze({ from: Object.freeze(from), to, actor });
export const DISPUTE_TRANSITIONS = Object.freeze({
  open: move(['received'], 'opened', 'system'),
  assemble: move(['opened'], 'evidence_due', 'system'),
  submit: move(['evidence_due'], 'submitted', 'analyst'),
  accept: move(['opened', 'evidence_due'], 'accepted', 'analyst'),
  deadline_missed: move(['opened', 'evidence_due'], 'lost', 'system'),
  decide_won: move(['submitted'], 'won', 'system'),
  decide_lost: move(['submitted'], 'lost', 'system')
});

export const isTerminal = (state) => TERMINAL_STATES.includes(state);

export function transition(state, action, { actor } = {}) {
  const t = Object.hasOwn(DISPUTE_TRANSITIONS, action) ? DISPUTE_TRANSITIONS[action] : null;
  if (!t) return { ok: false, code: 'unknown_action' };
  if (actor !== t.actor) return { ok: false, code: 'actor_mismatch' };
  if (!t.from.includes(state)) return { ok: false, code: 'invalid_transition' };
  return { ok: true, from: state, to: t.to, action };
}

export const DAY_MS_MIN = 100;
export const DAY_MS_MAX = 86400000;
export const validDayMs = (v) => Number.isInteger(v) && v >= DAY_MS_MIN && v <= DAY_MS_MAX;

/** iso + days x dayMs as a canonical UTC ISO instant; null for a bad instant, day count (0..365) or day length. */
export function instantPlusDays(iso, days, dayMs) {
  const c = canonicalInstant(iso);
  if (c === null || !validDayMs(dayMs) || !(Number.isFinite(days) && days >= 0 && days <= 365)) return null;
  return new Date(Date.parse(c) + Math.round(days * dayMs)).toISOString();
}

/** 'none' outside the deadline states; 'invalid' for an unreadable deadline or day length; 'missed' at or after dueAt;
 *  'near' from escalateDays simulated days before dueAt; else 'ok'. */
export function deadlineStatus({ state, nowMs, dueAt, dayMs, escalateDays }) {
  if (!DEADLINE_STATES.includes(state)) return 'none';
  const c = canonicalInstant(dueAt);
  if (c === null || !validDayMs(dayMs) || !Number.isFinite(nowMs)) return 'invalid';
  const due = Date.parse(c);
  if (nowMs >= due) return 'missed';
  return nowMs >= due - escalateDays * dayMs ? 'near' : 'ok';
}

const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };

/** Validates a reason-code table: unverified (spec §8: identifiers are marked unverified until checked against a repository
 *  source), response days 1..60 per category, escalation shorter than every window, decision delay 1..60, and for each
 *  listed network a code map covering every category with codes of 2-8 characters [A-Z0-9.-]. */
export function validateReasonTable(t, { networks }) {
  const fail = (m) => { throw Object.assign(new Error(`dispute reason table invalid: ${m}`), { code: 'reason_table_invalid' }); };
  if (!t || typeof t !== 'object') fail('not an object');
  if (typeof t.version !== 'string' || !/^[a-z0-9-]{1,40}$/.test(t.version)) fail('version');
  if (t.verified !== false) fail('verified must be false');
  for (const c of REASON_CATEGORIES) if (!(Number.isInteger(t.responseDays?.[c]) && t.responseDays[c] >= 1 && t.responseDays[c] <= 60)) fail(`responseDays.${c}`);
  if (!(Number.isInteger(t.escalateDays) && t.escalateDays >= 1 && t.escalateDays < Math.min(...REASON_CATEGORIES.map(c => t.responseDays[c])))) fail('escalateDays');
  if (!(Number.isInteger(t.decisionDays) && t.decisionDays >= 1 && t.decisionDays <= 60)) fail('decisionDays');
  if (!t.networks || typeof t.networks !== 'object') fail('networks');
  for (const n of Object.keys(t.networks)) if (!networks.includes(n)) fail(`unknown network ${n}`);
  for (const n of networks) {
    const codes = t.networks[n];
    if (!codes || typeof codes !== 'object') fail(`networks.${n}`);
    for (const [code, cat] of Object.entries(codes)) if (!/^[A-Z0-9.-]{2,8}$/.test(code) || !REASON_CATEGORIES.includes(cat)) fail(`networks.${n}.${code}`);
    for (const c of REASON_CATEGORIES) if (!Object.values(codes).includes(c)) fail(`networks.${n} lacks ${c}`);
  }
  return deepFreeze(structuredClone(t));
}
