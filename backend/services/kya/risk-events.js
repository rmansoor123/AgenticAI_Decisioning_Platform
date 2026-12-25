// backend/services/kya/risk-events.js — the risk events of one verification (plan K2 Task 4): domain `kya`, one row per kind; and the one of
// a confirmed liability case (plan K4 Task 4).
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
  /** One row, once. */
  async function writeOne({ eventId, kind, metadata, createdAt, runId, simulated }) {
    const db = getDb();
    if (await db.getById('risk_events', 'event_id', eventId)) return 'exists';
    const now = clock();
    while (writes.length && writes[0] <= now - HOUR_MS) writes.shift();
    if (writes.length >= maxPerHour) return 'capped';
    await db.insert('risk_events', 'event_id', eventId, {
      eventId, domain: RISK_EVENT_DOMAIN, eventType: kind.toUpperCase(), riskScore: null,   // the table's upper-case convention
      metadata, createdAt, runId: runId ?? null, simulated: simulated === true
    });
    writes.push(now);
    return 'written';
  }
  return {
    /** One of `written`, `exists` and `capped` per kind; [] when there is nothing to report. A failed read or write is thrown. */
    async write(verification) {
      const results = [];
      for (const [kind, codes, version] of kindsOf(verification, reviewFromLevel)) {
        const { verificationId, ts, runId, simulated } = verification;
        results.push(await writeOne({ eventId: `RE-${letterIdFor('KYA-', `risk:${kind}:${verificationId}`)}`, kind, metadata: { verificationId, codes: [...codes], version }, createdAt: ts, runId, simulated }));
      }
      return results;
    },
    /** A person confirmed who carries the loss: one row per confirmation. `exists`, `capped` or `written`; a failure is thrown. */
    liabilityAssigned({ liabilityId, version, confirmed, proposal, runId, simulated }) {
      return writeOne({
        eventId: `RE-${letterIdFor('KYA-', `liability:${liabilityId}:${version}`)}`, kind: 'liability_assigned',
        metadata: { liabilityId, party: confirmed.party, rule: proposal.rule, rulesVersion: proposal.version }, createdAt: confirmed.at, runId, simulated
      });
    }
  };
}
