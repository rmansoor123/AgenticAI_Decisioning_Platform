// backend/services/ato/simulator/plan-builder.js — collects events in generation order, then sorts by ts and assigns ids.
import { createHash } from 'crypto';
import { hashInt } from './rng.js';

export const MIN = 60e3;
export const HOUR = 3600e3;
export const DAY = 86400e3;
/** A run-id timestamp: UTC yyyymmddThhmm (exported once; the CLI and the scheduler both name runs with it). */
export const compactTs = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 13);
export const STAGES = Object.freeze(['ACCESS', 'PERSISTENCE', 'CASHOUT_SETUP', 'CASHOUT']);

export function stagesOf(types, { hijack = false } = {}) {
  const has = (...t) => t.some(x => types.includes(x));
  const reached = {
    ACCESS: hijack || has('LOGIN_SUCCESS'),
    PERSISTENCE: has('EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET'),
    CASHOUT_SETUP: has('BANK_CHANGED'),
    CASHOUT: has('PAYOUT_REQUESTED')
  };
  return STAGES.filter(s => reached[s]);
}

const SESSION_PLACEHOLDER = '\u0000ses:';
const DEFAULTS = Object.freeze({ sessionId: null, deviceFingerprint: null, ip: null, geo: null, userAgent: null, outcome: null, mfaMethod: null, change: null, amount: null, channel: 'web' });

export class PlanBuilder {
  constructor({ runId, idPrefix = runId }) {
    this.runId = runId;
    this.idPrefix = idPrefix;
    this.items = [];
    this.labels = [];
    this.sessionSeq = 0;
  }

  /** A placeholder; the real `SES-<idPrefix>-<seq>` is assigned in finalize() in ts order (fix round 1 I1), so a
   *  session's number reflects when it started, never whether a campaign or benign traffic generated it. */
  session() {
    this.sessionSeq += 1;
    return `${SESSION_PLACEHOLDER}${this.sessionSeq}`;
  }

  emit(fields) {
    const k = this.items.length;
    this.items.push({ ...fields, k });
    return k;
  }

  label(l) { this.labels.push(l); }

  /** `initialMfa` (sellerId -> method, 'none' for no MFA): replays MFA_RESET events in ts order and stamps every MFA
   *  prompt / MFA login with the method in force at its ts (ruling 11; re-review N2). Benign traffic is generated before
   *  campaigns, so a benign prompt after an attack's own reset is aligned here; campaign targets are chosen so their own
   *  prompts already match. A denied outcome only exists for push. */
  finalize({ initialMfa = null } = {}) {
    const order = [...this.items].sort((a, b) => a.ts - b.ts || a.k - b.k);
    if (initialMfa) {
      const current = new Map(initialMfa);
      for (const it of order) {
        if (it.type === 'MFA_RESET') { current.set(it.sellerId, it.change.after.method); continue; }
        const prompt = it.type.startsWith('MFA_CHALLENGE') || (it.type === 'LOGIN_SUCCESS' && it.mfaMethod != null);
        const method = current.get(it.sellerId);
        if (!prompt || !method || method === 'none' || it.mfaMethod === method) continue;
        it.mfaMethod = method;
        if (it.outcome === 'denied' && method !== 'push') it.outcome = 'failure';
      }
    }
    const idOf = new Map();
    const sessionOf = new Map();
    const sessionFor = (placeholder) => {
      if (placeholder == null) return null;
      if (!sessionOf.has(placeholder)) sessionOf.set(placeholder, `SES-${this.idPrefix}-${String(sessionOf.size + 1).padStart(5, '0')}`);
      return sessionOf.get(placeholder);
    };
    const events = order.map((it, i) => {
      const eventId = `AEV-${this.idPrefix}-${String(i + 1).padStart(6, '0')}`;
      idOf.set(it.k, eventId);
      const { k, ts, type, sellerId, sessionId, ...rest } = it;
      return { schemaVersion: 1, eventId, type, sellerId, ...DEFAULTS, ...rest, sessionId: sessionFor(sessionId), ts: new Date(ts).toISOString(), simulated: true, runId: this.runId };
    });
    const realSession = (p) => {
      if (!sessionOf.has(p)) throw new Error('label references a session no event opened');
      return sessionOf.get(p);
    };
    const labels = this.labels.map(l => ({
      labelId: `GT-${l.campaignId}-${l.sellerId}`, runId: this.runId, campaignId: l.campaignId, attackType: l.attackType,
      sellerId: l.sellerId, sessionIds: l.sessionIds.map(realSession), eventIds: l.eventKeys.map(k => idOf.get(k)), stagesReached: l.stages, simulated: true
    }));
    return { events, labels };
  }
}

/** A login with the account's configured MFA (ruling 11): optional denied/failed prompts, one pass, then LOGIN_SUCCESS. */
export function emitLogin(b, a) {
  const base = { sellerId: a.sellerId, deviceFingerprint: a.deviceFingerprint, ip: a.ip, geo: a.geo, userAgent: a.userAgent, channel: a.channel ?? 'web' };
  const keys = [];
  if (a.mfa && a.mfa !== 'none') {
    const failures = a.mfaFailures || 0;
    let t = a.ts - 20_000 - failures * 30_000;
    for (let i = 0; i < failures; i++) {
      keys.push(b.emit({ ...base, type: 'MFA_CHALLENGE_ISSUED', mfaMethod: a.mfa, ts: t }));
      keys.push(b.emit({ ...base, type: 'MFA_CHALLENGE_FAILED', mfaMethod: a.mfa, outcome: a.mfaFailOutcome ?? 'failure', ts: t + 15_000 }));
      t += 30_000;
    }
    keys.push(b.emit({ ...base, type: 'MFA_CHALLENGE_ISSUED', mfaMethod: a.mfa, ts: t }));
    keys.push(b.emit({ ...base, type: 'MFA_CHALLENGE_PASSED', mfaMethod: a.mfa, outcome: 'success', ts: t + 10_000 }));
  }
  const sessionId = b.session();
  keys.push(b.emit({ ...base, type: 'LOGIN_SUCCESS', sessionId, mfaMethod: a.mfa && a.mfa !== 'none' ? a.mfa : null, outcome: 'success', ts: a.ts }));
  return { sessionId, keys, base: { ...base, sessionId } };
}

export function bankFor(runId, sellerId, n, last4) {
  return { token: `btok_${createHash('sha256').update(`${runId}:${sellerId}:${n}`).digest('hex').slice(0, 24)}`, last4: String(Math.abs(last4) % 10000).padStart(4, '0') };
}

// Shared value builders (fix round 1 I2): attacker and benign events draw every identifier and value from the same
// formats and ranges, so no field encodes role.
/** One opaque device fingerprint format for every device; the key (seller slot or campaign slot) is hashed away. */
export const fingerprintFor = (runId, key) => `fp:${createHash('sha256').update(`fp:${runId}:${key}`).digest('hex').slice(0, 24)}`;
/** A changed email address: the seller's local part plus an opaque 6-hex suffix. */
export const changedEmailFor = (sellerId, key) => `${sellerId.toLowerCase()}.${createHash('sha256').update(`email:${key}`).digest('hex').slice(0, 6)}@example.test`;
/** A synthetic phone number in the +1-555 fiction range. */
export const phoneFor = (key) => `+1-555-${String(hashInt(`phone:${key}`) % 10000).padStart(4, '0')}`;
/** Payout amount, one range for everyone. */
export const payoutAmount = (rng) => rng.int(100, 9000);
