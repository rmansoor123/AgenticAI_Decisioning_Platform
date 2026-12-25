// backend/services/kya/farms/risk-events.js — the one risk event of a farm (plan K3 Task 5): domain `kya`, written directly like those
// of a verification (../risk-events.js), with an id made from the farm's. It says which farm, which families and how many members, and
// nothing of who they are: no operator, agent, principal, key or hash. Bounded per rolling hour (per process).
import { letterIdFor } from '../../../agents/core/agent-identity/ids.js';
import { RISK_EVENT_DOMAIN } from '../constants.js';

export const FARM_EVENTS_MAX_PER_HOUR = 100;
const HOUR_MS = 3600e3;
const KIND = 'farm_detected';

export function createFarmRiskEvents({ getDb, clock = Date.now, maxPerHour = FARM_EVENTS_MAX_PER_HOUR }) {
  const writes = [];   // write times (ms) inside the last hour
  return {
    /** `farm`: its kya_campaigns row. -> 'written' | 'exists' | 'capped' (ask again later). A failed read or write is thrown. */
    async write({ campaignId, families, evidence, version, runId, simulated }, detectedAt) {
      const eventId = `RE-${letterIdFor('KYA-', `risk:${KIND}:${campaignId}`)}`;
      const db = getDb();
      if (await db.getById('risk_events', 'event_id', eventId)) return 'exists';
      const now = clock();
      while (writes.length && writes[0] <= now - HOUR_MS) writes.shift();
      if (writes.length >= maxPerHour) return 'capped';
      await db.insert('risk_events', 'event_id', eventId, {
        eventId, domain: RISK_EVENT_DOMAIN, eventType: KIND.toUpperCase(), riskScore: null,
        metadata: { campaignId, families: [...families], memberCount: evidence.memberCount, version }, createdAt: detectedAt, runId: runId ?? null, simulated: simulated === true
      });
      writes.push(now);
      return 'written';
    }
  };
}
