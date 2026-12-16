// backend/services/payments/risk-events.js — plan P1 ruling 12. high/critical checkouts become risk_events rows written
// DIRECTLY (deterministic id of 16 digit-free LETTERS (a-p, from sha256; not hex), getById then insert: the ATO-3 pattern recovery/service.js:425-429), never through
// emitRiskEvent (it publishes risk:event on the WebSocket bus and recalculates the profile). Subject = `merchantId`, NOT
// `sellerId` (final review I3): the existing seller-level readers (risk profile, policy-enforcement and cross-domain agent
// tools) key by sellerId only, so a merchant-keyed row never counts as the merchant's own violation. Wiring payments events
// into merchant risk is P2's decision. Metadata carries ids and versions only. Bounded per rolling hour.
import { createHash } from 'crypto';
import { toLetters } from '../../agents/core/payment-risk/hashing.js';
import { RISK_EVENT_DOMAIN, RISK_EVENT_TYPE, RISK_EVENT_BANDS, RISK_EVENTS_MAX_PER_HOUR } from './constants.js';

/** RE-PAY- + 16 letters a-p (toLetters of the sha256 hex), so the id never holds a digit run (A12). */
export const riskEventIdFor = (checkoutId) => `RE-PAY-${toLetters(createHash('sha256').update(`checkout:${checkoutId}`).digest('hex')).slice(0, 16)}`;

export const riskEventRow = (eventId, checkout, score) => ({
  eventId, merchantId: checkout.merchantId, domain: RISK_EVENT_DOMAIN, eventType: RISK_EVENT_TYPE, riskScore: score.value,
  metadata: { checkoutId: checkout.checkoutId, band: score.band, weightsVersion: score.weightsVersion, featuresVersion: score.featuresVersion },
  createdAt: checkout.ts, runId: checkout.runId, simulated: checkout.simulated === true
});

export function createRiskEventWriter({ getDb, clock = Date.now, enabled = true, maxPerHour = RISK_EVENTS_MAX_PER_HOUR }) {
  // Known limit (M3): the cap is per process and resets on restart (Task 13a documents it).
  const writes = [];   // write times (ms) inside the last hour
  return {
    async write({ checkout, score }) {
      if (!enabled) return 'disabled';
      if (!RISK_EVENT_BANDS.includes(score?.band)) return 'skipped_band';
      const now = clock();
      while (writes.length && writes[0] <= now - 3600e3) writes.shift();
      if (writes.length >= maxPerHour) return 'capped';
      const eventId = riskEventIdFor(checkout.checkoutId);
      const db = getDb();
      if (await db.getById('risk_events', 'event_id', eventId)) return 'exists';
      await db.insert('risk_events', 'event_id', eventId, riskEventRow(eventId, checkout, score));
      writes.push(now);
      return 'written';
    }
  };
}
