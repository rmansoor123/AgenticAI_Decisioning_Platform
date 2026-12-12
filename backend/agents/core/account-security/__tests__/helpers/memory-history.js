// In-memory AuthHistory double (same method contract as history.js) for the scorer benchmark: a "stubbed store" (R5).
export class MemoryHistory {
  constructor({ events = [], sessions = [], devices = [], changes = [], ipRep = {}, identities = {} } = {}) {
    Object.assign(this, { events, sessions, changes, ipRep, identities });
    this.devices = new Map(devices.map(d => [d.deviceId, d]));
    this.sessionById = new Map(sessions.map(s => [s.sessionId, s]));
  }
  async device(id) { return this.devices.get(id) || null; }
  async session(id) { return this.sessionById.get(id) || null; }
  async previousSession(accountId, beforeIso, exclude) {
    return this.sessions.filter(s => s.accountId === accountId && s.createdAt < beforeIso && s.sessionId !== exclude).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null;
  }
  async countEvents({ by, key, type, sinceIso, untilIso }) {
    const f = { account: 'accountId', ip: 'ip', device: 'deviceId' }[by];
    return this.events.filter(e => e[f] === key && e.type === type && e.ts >= sinceIso && e.ts < untilIso).length;
  }
  async loginHours(accountId, beforeIso, limit) {
    return this.events.filter(e => e.accountId === accountId && e.type === 'LOGIN_SUCCESS' && e.ts < beforeIso).slice(-limit).map(e => new Date(e.ts).getUTCHours());
  }
  async countChanges(accountId, sinceIso, untilIso) { return this.changes.filter(c => c.accountId === accountId && c.ts >= sinceIso && c.ts < untilIso).length; }
  async ipReputation(ip) { return this.ipRep[ip] || null; }
  async identity(accountId) { return this.identities[accountId] || null; }
  async externalSignals() { return 0; }
}
