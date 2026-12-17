// backend/agents/core/payment-risk/actions.js
/**
 * Checkout-friction decision primitives (plan P2 rulings 3-8, 14). Pure, domain-neutral, side-effect free. The domain
 * wiring maps actions to its policies and does every read and write. Money is handled in integer cents; liability follows
 * the stored issuer result (3-D Secure liability shift); holds expire by event time; the agent band is raise-only.
 */
import { BANDS } from './bands.js';
import { TS_RE } from './event-schema.js';
import { ISSUER_DECISIONS, LIABILITY_SHIFT_OUTCOMES, MAX_AMOUNT } from './vocabulary.js';

export const ACTIONS = Object.freeze(['require_3ds', 'manual_review', 'decline', 'velocity_hold']);
export const OUTCOMES = Object.freeze(['would_have', 'flagged', 'review_queued', 'executed']);
export const HOLD_KINDS = Object.freeze(['card', 'device', 'bin']);
export const LIABILITY_CARRIERS = Object.freeze(['issuer', 'merchant', 'none', 'pending']);
export const AGENT_VERDICTS = Object.freeze(['APPROVE', 'CHALLENGE', 'BLOCK']);
/** The effect an EXECUTED action has on its own simulated checkout (ruling 4). */
export const PREVENTION_STATE_OF = Object.freeze({ decline: 'declined', velocity_hold: 'held', require_3ds: 'challenge_required', manual_review: 'review_required' });
export const STATE_RANK = Object.freeze({ review_required: 1, challenge_required: 2, held: 3, declined: 4 });
const CODE_RE = /^[a-z0-9_]{1,64}$/;
const MAX_TTL_MINUTES = 10080;   // 7 days

/** The outcome a resolved mode produces (ruling 3). Anything that is not a known enforcing mode records would_have. */
export function outcomeFor(mode) {
  if (mode === 'flag') return 'flagged';
  if (mode === 'escalate') return 'review_queued';
  if (mode === 'block') return 'executed';
  return 'would_have';
}

/** Integer cents of a valid amount (0 < amount <= MAX_AMOUNT), else null. */
export const centsOf = (amount) => {
  if (!(typeof amount === 'number' && Number.isFinite(amount) && amount > 0 && amount <= MAX_AMOUNT)) return null;
  const c = Math.round(amount * 100);
  return c >= 1 ? c : null;   // a positive amount below half a cent is not a priceable amount
};
export const usdOf = (cents) => (Number.isInteger(cents) ? cents / 100 : null);

/** Who carries a fraud loss for this checkout under the 3-D Secure liability shift (ruling 5). */
export function liabilityOf(issuer) {
  if (!issuer || typeof issuer !== 'object' || !ISSUER_DECISIONS.includes(issuer.decision)) return { carrier: 'pending', basis: 'issuer_pending', threeDS: null };
  const threeDS = typeof issuer.threeDS === 'string' ? issuer.threeDS : null;
  if (issuer.decision !== 'approved') return { carrier: 'none', basis: 'not_authorized', threeDS };
  const shifted = issuer.liabilityShift === true && LIABILITY_SHIFT_OUTCOMES.includes(threeDS);
  return shifted ? { carrier: 'issuer', basis: 'three_ds_shift', threeDS } : { carrier: 'merchant', basis: 'no_shift', threeDS };
}

function schemaError(msg) { return Object.assign(new Error(`actions config: ${msg}`), { code: 'actions_schema' }); }

/** Validates a rules file: one rule per action; band rules name known bands; the hold rule names known features and kinds. */
export function validateActionsConfig(cfg, { featureIds }) {
  if (!cfg || typeof cfg.version !== 'string' || !/^pay-actions-[a-z0-9-]{1,40}$/.test(cfg.version)) throw schemaError('version');
  if (!Array.isArray(cfg.rules)) throw schemaError('rules');
  if (!Array.isArray(featureIds)) throw schemaError('featureIds');
  const seen = new Set();
  const ids = new Set();
  for (const r of cfg.rules) {
    if (!r || typeof r.id !== 'string' || !CODE_RE.test(r.id)) throw schemaError('rule id');
    if (ids.has(r.id)) throw schemaError(`duplicate rule id ${r.id}`);
    ids.add(r.id);
    if (!ACTIONS.includes(r.action) || seen.has(r.action)) throw schemaError(`action ${r?.action}`);
    seen.add(r.action);
    if (r.action === 'velocity_hold') {
      if (!Array.isArray(r.triggers) || !r.triggers.length) throw schemaError('triggers');
      const kinds = new Set();
      for (const t of r.triggers) {
        if (!HOLD_KINDS.includes(t?.kind) || kinds.has(t.kind)) throw schemaError('hold kind');
        kinds.add(t.kind);
        if (!featureIds.includes(t.feature)) throw schemaError(`feature ${t.feature}`);
        if (!(typeof t.rawGte === 'number' && Number.isFinite(t.rawGte) && t.rawGte > 0)) throw schemaError('rawGte');
        if (!(Number.isInteger(t.ttlMinutes) && t.ttlMinutes >= 1 && t.ttlMinutes <= MAX_TTL_MINUTES)) throw schemaError('ttlMinutes');
        if (t.smallAmountOnly !== undefined && typeof t.smallAmountOnly !== 'boolean') throw schemaError('smallAmountOnly');
      }
    } else {
      if (!Array.isArray(r.bands) || !r.bands.length || !r.bands.every(b => BANDS.includes(b))) throw schemaError('bands');
      if (r.action === 'decline' && !r.bands.every(b => b === 'high' || b === 'critical')) throw schemaError('decline bands');
      if (r.minAmount !== undefined && !(typeof r.minAmount === 'number' && Number.isFinite(r.minAmount) && r.minAmount >= 0 && r.minAmount <= MAX_AMOUNT)) throw schemaError('minAmount');
    }
  }
  for (const a of ACTIONS) if (!seen.has(a)) throw schemaError(`missing action ${a}`);
  return cfg;
}

/** The actions a checkout fires (ruling 7). Band rules use the effective band; velocity triggers use raw values (pass 1 only). */
export function selectActions({ band, amount, raw }, cfg) {
  const out = [];
  for (const r of cfg.rules) {
    if (r.action === 'velocity_hold') {
      if (!raw || typeof raw !== 'object') continue;
      const hits = r.triggers.filter(t => Object.hasOwn(raw, t.feature) && typeof raw[t.feature] === 'number' && Number.isFinite(raw[t.feature]) && raw[t.feature] >= t.rawGte);
      if (hits.length) out.push({ ruleId: r.id, action: r.action, reasonCodes: hits.map(t => `trigger_${t.feature}`), holds: hits.map(t => ({ kind: t.kind, ttlMinutes: t.ttlMinutes, smallAmountOnly: t.smallAmountOnly === true })) });
      continue;
    }
    if (!r.bands.includes(band)) continue;
    if (r.minAmount && !(centsOf(amount) !== null && centsOf(amount) >= Math.round(r.minAmount * 100))) continue;
    out.push({ ruleId: r.id, action: r.action, reasonCodes: [`band_${band}`, ...(r.minAmount ? [`amount_gte_${String(r.minAmount).replace(/\D/g, '_')}`] : [])], holds: [] });
  }
  return out;
}

/** The canonical UTC ISO form (toISOString) of an event-grammar instant, else null. The single definition (F5): an impossible
 *  calendar date (V8 rolls 2026-02-31 over to 3 March) is rejected, because its calendar fields do not survive the round trip. */
export function canonicalInstant(ts) {
  if (typeof ts !== 'string' || !TS_RE.test(ts)) return null;
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return null;
  const iso = new Date(t).toISOString();
  return iso.slice(0, 19) === ts.slice(0, 19) ? iso : null;
}
const instantOf = (iso) => { const c = canonicalInstant(iso); return c === null ? NaN : Date.parse(c); };

/** Expiry instant (canonical UTC ISO) of a hold placed at heldAtIso; null for a non-canonical instant or a ttl outside 1..MAX_TTL_MINUTES. */
export function expiresAtOf(heldAtIso, ttlMinutes) {
  const t = instantOf(heldAtIso);
  if (!Number.isFinite(t) || !(Number.isInteger(ttlMinutes) && ttlMinutes >= 1 && ttlMinutes <= MAX_TTL_MINUTES)) return null;
  return new Date(t + ttlMinutes * 60000).toISOString();
}

/** A hold covers a checkout at event time ts when heldAt <= ts < expiresAt (instants compared as epoch numbers; anything
 *  non-canonical is inactive) and, for a small-amount hold, the amount in cents is <= smallAmount in cents. */
export function holdActive(hold, { ts, amount, smallAmount }) {
  if (!hold) return false;
  const from = instantOf(hold.heldAt), to = instantOf(hold.expiresAt), at = instantOf(ts);
  if (!(Number.isFinite(from) && Number.isFinite(to) && Number.isFinite(at))) return false;
  if (!(from <= at && at < to)) return false;
  if (!hold.smallAmountOnly) return true;
  const a = centsOf(amount), cap = centsOf(smallAmount);
  return a !== null && cap !== null && a <= cap;
}

/** The strongest prevention state among records (declined > held > challenge_required > review_required), else null. */
export function preventionStateOf(records) {
  let best = null;
  for (const r of records || []) {
    const s = r?.preventionState;
    if (Object.hasOwn(STATE_RANK, s) && (!best || STATE_RANK[s] > STATE_RANK[best])) best = s;
  }
  return best;
}

/** Raise-only agent band (ruling 14): BLOCK lifts grey to high; nothing else moves a band. An escalated verdict (the
 *  platform's governance overrode the agent's action to REVIEW) never raises: the override is honoured, not bypassed. */
export const agentBand = ({ verdict, band, escalated = false }) => (escalated !== true && verdict === 'BLOCK' && band === 'grey' ? 'high' : band);
