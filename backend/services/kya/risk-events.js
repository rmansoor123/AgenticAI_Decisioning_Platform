// backend/services/kya/risk-events.js — the risk events of one verification (plan K2 Task 4): domain `kya`, one row per kind.
// Written DIRECTLY like the Payments rows (deterministic id, getById before insert), never through emitRiskEvent (it publishes
// on the WebSocket bus and recalculates a profile). The metadata holds the verification id, codes and a version; no agent,
// operator, counterparty or checkout id, so no reader can count a row against somebody. riskScore is null: KYA gives codes, not
// scores. Bounded per rolling hour (per process, reset by a restart).
import { MANDATE_CODES } from '../../agents/core/agent-identity/verification.js';
import { letterIdFor } from '../../agents/core/agent-identity/ids.js';
import { RISK_EVENT_DOMAIN } from './constants.js';

export const RISK_EVENTS_MAX_PER_HOUR = 500;
const HOUR_MS = 3600 * 1000;

/** The kinds this verification is worth, each with its codes and the version that decided it. */
function kindsOf({ result, codes, hijack, version }, reviewFromLevel) {
  const kinds = [];
  const mandate = codes.filter(c => MANDATE_CODES.includes(c));
  if (mandate.length) kinds.push(['mandate_violation', mandate, version]);
  else if (result === 'invalid') kinds.push(['agent_invalid', codes, version]);
  if (hijack.level >= reviewFromLevel) kinds.push(['hijack_suspected', hijack.signals, hijack.version]);
  return kinds;
}

export function createKyaRiskEvents({ getDb, reviewFromLevel, clock = Date.now, maxPerHour = RISK_EVENTS_MAX_PER_HOUR }) {
  const writes = [];   // write times (ms) inside the last hour
  return {
    /** One of `written`, `exists` and `capped` per kind; [] when there is nothing to report. A failed read or write is thrown. */
    async write(verification) {
      const results = [];
      for (const [kind, codes, version] of kindsOf(verification, reviewFromLevel)) {
        const { verificationId, ts, runId, simulated } = verification;
        const eventId = `RE-${letterIdFor('KYA-', `risk:${kind}:${verificationId}`)}`;
        const db = getDb();
        if (await db.getById('risk_events', 'event_id', eventId)) { results.push('exists'); continue; }
        const now = clock();
        while (writes.length && writes[0] <= now - HOUR_MS) writes.shift();
        if (writes.length >= maxPerHour) { results.push('capped'); continue; }
        await db.insert('risk_events', 'event_id', eventId, {
          eventId, domain: RISK_EVENT_DOMAIN, eventType: kind.toUpperCase(), riskScore: null,   // the table's upper-case convention
          metadata: { verificationId, codes: [...codes], version }, createdAt: ts, runId: runId ?? null, simulated: simulated === true
        });
        writes.push(now);
        results.push('written');
      }
      return results;
    }
  };
}
