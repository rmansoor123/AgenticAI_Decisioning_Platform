// backend/agents/core/account-security/history.js
/** Read-side view of the account-security stores used to gather feature inputs. Baselines (known devices, login hours,
 *  usual geo) come only from recorded history (R5). Domain wiring injects the identity lookup and external signals.
 *  Every limited query is bounded on ts in its WHERE clause (the database orders by insertion time, not by ts), so
 *  login hours and the previous session look back the number of days declared in features.json. */
import { featureParams } from './features.js';

const DAY_MS = 86400e3;

export class AuthHistory {
  constructor({ events, sessions, devices, journal, ipReputation, identityOf = async () => null, externalSignals = async () => 0, loginLookbackDays = featureParams('login_hour_deviation').lookbackDays, sessionLookbackDays = featureParams('travel_kmh').lookbackDays }) {
    Object.assign(this, { events, sessions, devices, journal, ipRep: ipReputation, identityOf, externalSignalsOf: externalSignals, loginLookbackDays, sessionLookbackDays });
  }
  _since(beforeIso, days) { return new Date(Date.parse(beforeIso) - days * DAY_MS).toISOString(); }
  device(deviceId) { return this.devices.get(deviceId); }
  session(sessionId) { return this.sessions.get(sessionId); }
  previousSession(accountId, beforeIso, excludeSessionId) {
    return this.sessions.previous(accountId, beforeIso, excludeSessionId, this._since(beforeIso, this.sessionLookbackDays));
  }
  countEvents(q) { return this.events.count(q); }
  async loginHours(accountId, beforeIso, limit) {
    const logins = await this.events.list({ by: 'account', key: accountId, type: 'LOGIN_SUCCESS', sinceIso: this._since(beforeIso, this.loginLookbackDays), untilIso: beforeIso, limit, order: 'desc' });
    return logins.map(e => new Date(e.ts).getUTCHours());
  }
  countChanges(accountId, sinceIso, untilIso) { return this.journal.count(accountId, sinceIso, untilIso); }
  ipReputation(ip) { return this.ipRep.get(ip); }
  identity(accountId) { return this.identityOf(accountId); }
  externalSignals(accountId, sinceIso, untilIso) { return this.externalSignalsOf(accountId, sinceIso, untilIso); }
}
