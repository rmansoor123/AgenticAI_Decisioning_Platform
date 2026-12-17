// backend/services/payments/disputes/ato-loss-reader.js
/**
 * Read-only ATO funds_lost reader (spec §7, §9; plan P3 ruling 10). Reads ATO's risk_events rows (domain 'ato', eventType
 * 'FUNDS_LOST', written by services/ato/recovery/service.js:429; ATO code is not modified) in a bounded window and mirrors
 * each into one pay_losses row (source ato_funds_lost, basis ato_recovery; no ledger posting: ATO never posted one). Every
 * sync also removes mirror rows whose source event no longer exists, so an ATO run cleanup propagates within one interval.
 * It writes pay_losses only (never risk_events, cases or an ATO table). Admin views show the subject's kind only.
 */
import { rowData } from '../../../agents/core/account-security/fields.js';
import { usdOf, canonicalInstant } from '../../../agents/core/payment-risk/actions.js';
import { errorCode } from '../constants.js';
import { LossStore } from './stores.js';
import { lossIdFor } from './ids.js';

export const ATO_DOMAIN = 'ato';
export const ATO_FUNDS_LOST = 'FUNDS_LOST';
export const ATO_SYNC_DEFAULTS = Object.freeze({ lookbackDays: 30, maxRows: 5000 });
const ATO_EVENT_ID_RE = /^RE-ATO-FL-[A-Za-z0-9]{1,64}$/;

/** Amendment A6: an ATO amount is a positive number of whole cents (float noise of a summed amount tolerated), with NO
 *  checkout cap: centsOf's $50,000 bound is a checkout rule, and recovered ATO losses can exceed it. Else null. */
export function atoCentsOf(amountUsd) {
  if (typeof amountUsd !== 'number' || !Number.isFinite(amountUsd) || amountUsd <= 0) return null;
  const c = Math.round(amountUsd * 100);
  return Number.isSafeInteger(c) && c >= 1 && Math.abs(c - amountUsd * 100) < 1e-6 ? c : null;
}

export function mirrorRowOf(event, { now }) {
  const cents = atoCentsOf(event?.metadata?.amountUsd);
  const ts = canonicalInstant(event?.createdAt);
  if (!ATO_EVENT_ID_RE.test(String(event?.eventId)) || cents === null || !ts) return null;
  return {
    lossId: lossIdFor('ato_funds_lost', event.eventId), source: 'ato_funds_lost', basis: 'ato_recovery', amountCents: cents, amountUsd: usdOf(cents), currency: 'USD',
    checkoutId: null, disputeId: null, merchantId: null, analystReason: null, reviewerId: null,
    attribution: { reasonCategory: 'account_takeover', band: null, topFactor: null, carrier: 'platform' },
    posting: null, journalEntryIds: [], sourceRef: event.eventId, subjectKind: 'seller', subjectId: typeof event.sellerId === 'string' ? event.sellerId : null,
    caseRef: typeof event.metadata?.caseId === 'string' ? event.metadata.caseId : null,
    ts, runId: typeof event.runId === 'string' ? event.runId : null, simulated: event.simulated === true, recordedAt: now
  };
}

export class AtoLossReader {
  constructor({ getDb, clock = Date.now, config = ATO_SYNC_DEFAULTS }) {
    Object.assign(this, { getDb, clock, config });
    this.losses = new LossStore({ getDb });
    this.stats = { syncs: 0, mirrored: 0, removed: 0, invalid: 0, truncated: 0, syncFailed: 0, lastSyncAt: null, lastFailureCode: null };
  }

  async sync() {
    const now = new Date(this.clock()).toISOString();
    const since = new Date(this.clock() - this.config.lookbackDays * 86400000).toISOString();
    try {
      const db = this.getDb();
      const read = (await db.query('risk_events', "data->>'domain' = ? AND data->>'eventType' = ? AND data->>'createdAt' >= ?", [ATO_DOMAIN, ATO_FUNDS_LOST, since], this.config.maxRows + 1))
        .map(rowData).filter(e => e && e.domain === ATO_DOMAIN && e.eventType === ATO_FUNDS_LOST && typeof e.createdAt === 'string' && e.createdAt >= since);
      const truncated = read.length > this.config.maxRows;
      const out = { mirrored: 0, unchanged: 0, invalid: 0, removed: 0, truncated };
      const seen = new Set();
      for (const e of read.slice(0, this.config.maxRows)) {
        const row = mirrorRowOf(e, { now });
        if (!row) { out.invalid++; continue; }
        seen.add(row.sourceRef);
        const cur = await this.losses.get(row.lossId);
        if (cur && cur.amountCents === row.amountCents && cur.ts === row.ts && cur.runId === row.runId) { out.unchanged++; continue; }
        await this.losses.put(cur ? { ...row, recordedAt: cur.recordedAt } : row);
        out.mirrored++;
      }
      for (const m of await this.losses.listBySource('ato_funds_lost')) {
        if (seen.has(m.sourceRef)) continue;
        if (await db.getById('risk_events', 'event_id', m.sourceRef)) continue;   // outside the window but still there
        await db.delete('pay_losses', 'loss_id', m.lossId);
        out.removed++;
      }
      this.stats.syncs++;
      this.stats.mirrored += out.mirrored;
      this.stats.removed += out.removed;
      this.stats.invalid += out.invalid;
      if (truncated) this.stats.truncated++;
      this.stats.lastSyncAt = now;
      return out;
    } catch (err) {
      this.stats.syncFailed++;
      this.stats.lastFailureCode = errorCode(err);
      throw err;
    }
  }

  status() { return { ...this.stats }; }
}
