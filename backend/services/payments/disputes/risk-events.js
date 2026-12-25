// backend/services/payments/disputes/risk-events.js — DISPUTE_LOST and LOSS_POSTED (spec §9; plan P3 ruling 11). Written
// DIRECTLY like P1's CHECKOUT_SCORED rows (risk-events.js): no emitRiskEvent (no WebSocket publish, no profile recalculation),
// subject `merchantId` (never `sellerId`: the seller-level readers filter by sellerId only), riskScore null, metadata from a
// fixed whitelist (payments ids, category, source, basis, amount), deterministic id (idempotent), per-process hourly cap.
import { RISK_EVENT_DOMAIN, RISK_EVENTS_MAX_PER_HOUR, DISPUTE_RISK_EVENT_TYPES } from '../constants.js';
import { disputeRiskEventIdFor } from './ids.js';

const METADATA_KEYS = Object.freeze({
  [DISPUTE_RISK_EVENT_TYPES.DISPUTE_LOST]: Object.freeze(['disputeId', 'reasonCategory', 'amountUsd', 'decidedBy']),
  [DISPUTE_RISK_EVENT_TYPES.LOSS_POSTED]: Object.freeze(['lossId', 'source', 'basis', 'amountUsd', 'reasonCategory'])
});

export function disputeRiskEventRow(kind, { ref, merchantId, at, runId, simulated, metadata }) {
  const keys = METADATA_KEYS[kind];
  if (!keys) throw Object.assign(new Error('risk_event_kind'), { code: 'risk_event_kind' });
  return {
    eventId: disputeRiskEventIdFor(kind, ref), merchantId, domain: RISK_EVENT_DOMAIN, eventType: kind, riskScore: null,
    metadata: Object.fromEntries(keys.map(k => [k, metadata?.[k] ?? null])), createdAt: at, runId: runId ?? null, simulated: simulated === true
  };
}

export function createDisputeRiskEventWriter({ getDb, clock = Date.now, enabled = true, maxPerHour = RISK_EVENTS_MAX_PER_HOUR }) {
  const writes = [];   // write times inside the last hour (per process; resets on restart, as P1's cap)
  return {
    async write(kind, input) {
      if (!enabled) return 'disabled';
      const row = disputeRiskEventRow(kind, input);
      if (typeof row.merchantId !== 'string' || !row.merchantId || typeof row.createdAt !== 'string') return 'invalid';
      const db = getDb();
      if (await db.getById('risk_events', 'event_id', row.eventId)) return 'exists';
      const now = clock();
      while (writes.length && writes[0] <= now - 3600e3) writes.shift();
      if (writes.length >= maxPerHour) return 'capped';
      await db.insert('risk_events', 'event_id', row.eventId, row);
      writes.push(now);
      return 'written';
    }
  };
}
