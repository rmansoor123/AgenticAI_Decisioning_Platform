// backend/agents/core/account-security/step-up.js
/**
 * Step-up challenges (spec §7; plan ATO-2 ruling 9): one challenge per event (id = hash of the event id, so the id carries
 * no role or timing information), a 10-minute TTL, and the session effect of the outcome: PASSED satisfies the session,
 * FAILED revokes it, EXPIRED leaves it pending. Who answers is outside this module: the core never sees why a challenge
 * passed or failed. Rows carry runId/simulated when the event did (cleanup by run).
 */
import { createHash } from 'crypto';
import { assertField, rowData, isIsoTs, queryAllByRun } from './fields.js';
import { MFA_METHODS } from './event-types.js';

const TABLE = 'step_up_challenges';
const PK = 'challenge_id';
export const CHALLENGE_STATUSES = Object.freeze(['ISSUED', 'PASSED', 'FAILED', 'EXPIRED']);
export const STEP_UP_TTL_MS = 600000;
export const challengeIdFor = (eventId) => `CHL-${createHash('sha256').update(`chl:${eventId}`).digest('hex').slice(0, 16)}`;
const fail = (code, why) => Object.assign(new Error(`${code}: ${why}`), { code });

export class StepUpStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
  }

  async get(challengeId) { return challengeId ? rowData(await this.getDb().getById(TABLE, PK, challengeId)) : null; }

  async issue({ accountId, sessionId = null, eventId, method, ts, runId = null, simulated = false }) {
    if (!MFA_METHODS.includes(method)) throw fail('invalid_challenge', 'method');
    if (!isIsoTs(ts)) throw fail('invalid_challenge', 'ts');
    if (!eventId || !accountId) throw fail('invalid_challenge', 'ids');
    const challengeId = challengeIdFor(eventId);
    const existing = await this.get(challengeId);
    if (existing) return { challenge: existing, created: false };
    const challenge = {
      challengeId, [this.accountField]: accountId, sessionId, eventId, method, status: 'ISSUED',
      issuedAt: ts, expiresAt: new Date(Date.parse(ts) + STEP_UP_TTL_MS).toISOString(), resolvedAt: null, runId, simulated: simulated === true
    };
    await this.getDb().insert(TABLE, PK, challengeId, challenge);
    return { challenge, created: true };
  }

  async resolve(challengeId, outcome, atIso) {
    if (outcome !== 'PASSED' && outcome !== 'FAILED') throw fail('invalid_outcome', String(outcome).slice(0, 16));
    const c = await this.get(challengeId);
    if (!c) throw fail('unknown_challenge', 'not found');
    if (c.status !== 'ISSUED') return { challenge: c, changed: false };
    const next = { ...c, status: atIso > c.expiresAt ? 'EXPIRED' : outcome, resolvedAt: atIso };
    await this.getDb().insert(TABLE, PK, challengeId, next);
    return { challenge: next, changed: true };
  }

  /** Issued challenges past expiresAt (bounded on status + expiresAt in the WHERE clause), marked EXPIRED. */
  async expireDue(nowIso, limit = 500) {
    const rows = (await this.getDb().query(TABLE, "data->>'status' = ? AND data->>'expiresAt' < ?", ['ISSUED', nowIso], limit)).map(rowData)
      .filter(c => c && c.status === 'ISSUED' && c.expiresAt < nowIso);
    const out = [];
    for (const c of rows) {
      const next = { ...c, status: 'EXPIRED', resolvedAt: nowIso };
      await this.getDb().insert(TABLE, PK, c.challengeId, next);
      out.push(next);
    }
    return out;
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}

export class StepUpService {
  constructor({ challenges, sessions }) {
    this.challenges = challenges;
    this.sessions = sessions;
  }

  async issue(req) {
    const r = await this.challenges.issue(req);
    if (r.created && req.sessionId) {
      const s = await this.sessions.get(req.sessionId);
      if (s) await this.sessions.save({ ...s, stepUpRequired: true, stepUpChallengeId: r.challenge.challengeId });
    }
    return r;
  }

  async resolve(challengeId, outcome, atIso) {
    const r = await this.challenges.resolve(challengeId, outcome, atIso);
    if (r.changed && r.challenge.sessionId) {
      const s = await this.sessions.get(r.challenge.sessionId);
      if (s && r.challenge.status === 'PASSED') await this.sessions.save({ ...s, stepUpRequired: false, stepUpSatisfied: true });
      if (s && r.challenge.status === 'FAILED') await this.sessions.save({ ...s, stepUpRequired: false, status: 'REVOKED', revokedReason: 'step_up_failed', revokedAt: atIso });
    }
    return r;
  }

  expireDue(nowIso, limit) { return this.challenges.expireDue(nowIso, limit); }
}
