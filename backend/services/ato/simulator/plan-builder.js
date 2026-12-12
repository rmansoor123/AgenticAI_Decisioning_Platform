// backend/services/ato/simulator/plan-builder.js — collects events in generation order, then sorts by ts and assigns ids.
import { createHash } from 'crypto';

export const MIN = 60e3;
export const HOUR = 3600e3;
export const DAY = 86400e3;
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

const DEFAULTS = Object.freeze({ sessionId: null, deviceFingerprint: null, ip: null, geo: null, userAgent: null, outcome: null, mfaMethod: null, change: null, amount: null, channel: 'web' });

export class PlanBuilder {
  constructor({ runId, idPrefix = runId }) {
    this.runId = runId;
    this.idPrefix = idPrefix;
    this.items = [];
    this.labels = [];
    this.sessionSeq = 0;
  }

  session() {
    this.sessionSeq += 1;
    return `SES-${this.idPrefix}-${String(this.sessionSeq).padStart(5, '0')}`;
  }

  emit(fields) {
    const k = this.items.length;
    this.items.push({ ...fields, k });
    return k;
  }

  label(l) { this.labels.push(l); }

  finalize() {
    const order = [...this.items].sort((a, b) => a.ts - b.ts || a.k - b.k);
    const idOf = new Map();
    const events = order.map((it, i) => {
      const eventId = `AEV-${this.idPrefix}-${String(i + 1).padStart(6, '0')}`;
      idOf.set(it.k, eventId);
      const { k, ts, type, sellerId, ...rest } = it;
      return { schemaVersion: 1, eventId, type, sellerId, ...DEFAULTS, ...rest, ts: new Date(ts).toISOString(), simulated: true, runId: this.runId };
    });
    const labels = this.labels.map(l => ({
      labelId: `GT-${l.campaignId}-${l.sellerId}`, runId: this.runId, campaignId: l.campaignId, attackType: l.attackType,
      sellerId: l.sellerId, sessionIds: [...l.sessionIds], eventIds: l.eventKeys.map(k => idOf.get(k)), stagesReached: l.stages, simulated: true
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
