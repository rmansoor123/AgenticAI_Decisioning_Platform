// Step-up challenge (spec §7; plan ATO-2 ruling 9): opaque ids, 10-minute TTL, session effects, idempotent issue.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../safety/__tests__/helpers/fake-query-db.js';
import { SessionStore } from '../sessions.js';
import { StepUpStore, StepUpService, challengeIdFor, STEP_UP_TTL_MS } from '../step-up.js';

const TS = '2026-12-10T10:00:00.000Z';
const at = (min) => new Date(Date.parse(TS) + min * 60e3).toISOString();
const setup = async () => {
  const db = fakeQueryDb();
  const sessions = new SessionStore({ getDb: () => db, accountField: 'accountId' });
  await sessions.save({ sessionId: 'S1', accountId: 'A1', status: 'ACTIVE', createdAt: TS, lastSeenAt: TS, stepUpSatisfied: false });
  const challenges = new StepUpStore({ getDb: () => db, accountField: 'accountId' });
  return { db, sessions, challenges, svc: new StepUpService({ challenges, sessions }) };
};
const req = { accountId: 'A1', sessionId: 'S1', eventId: 'E1', method: 'totp', ts: TS, runId: 'R1', simulated: true };

describe('StepUpStore / StepUpService', () => {
  it('issues one opaque challenge per event (idempotent) and marks the session', async () => {
    const { svc, sessions, db } = await setup();
    const a = await svc.issue(req);
    expect(a.created).toBe(true);
    expect(a.challenge).toEqual({ challengeId: challengeIdFor('E1'), accountId: 'A1', sessionId: 'S1', eventId: 'E1', method: 'totp', status: 'ISSUED', issuedAt: TS, expiresAt: at(10), resolvedAt: null, runId: 'R1', simulated: true });
    expect(a.challenge.challengeId).toMatch(/^CHL-[0-9a-f]{16}$/);
    expect((await svc.issue(req)).created).toBe(false);
    expect(db.tables.get('step_up_challenges').size).toBe(1);
    expect(await sessions.get('S1')).toMatchObject({ stepUpRequired: true, stepUpChallengeId: a.challenge.challengeId, status: 'ACTIVE' });
    expect(STEP_UP_TTL_MS).toBe(600000);
  });
  it('PASSED satisfies the session; a second resolve changes nothing', async () => {
    const { svc, sessions } = await setup();
    const { challenge } = await svc.issue(req);
    expect((await svc.resolve(challenge.challengeId, 'PASSED', at(1))).challenge).toMatchObject({ status: 'PASSED', resolvedAt: at(1) });
    expect(await sessions.get('S1')).toMatchObject({ stepUpRequired: false, stepUpSatisfied: true, status: 'ACTIVE' });
    expect((await svc.resolve(challenge.challengeId, 'FAILED', at(2))).changed).toBe(false);
  });
  it('FAILED revokes the session', async () => {
    const { svc, sessions } = await setup();
    const { challenge } = await svc.issue(req);
    await svc.resolve(challenge.challengeId, 'FAILED', at(1));
    expect(await sessions.get('S1')).toMatchObject({ status: 'REVOKED', revokedReason: 'step_up_failed', revokedAt: at(1), stepUpRequired: false });
  });
  it('an answer after the TTL is EXPIRED; expireDue sweeps issued challenges past expiresAt (bounded query)', async () => {
    const { svc, challenges, db } = await setup();
    const { challenge } = await svc.issue(req);
    expect((await svc.resolve(challenge.challengeId, 'PASSED', at(11))).challenge.status).toBe('EXPIRED');
    const b = await svc.issue({ ...req, eventId: 'E2' });
    expect((await svc.expireDue(at(5))).length).toBe(0);
    expect((await svc.expireDue(at(11))).map(c => [c.challengeId, c.status])).toEqual([[b.challenge.challengeId, 'EXPIRED']]);
    expect(db.calls.filter(c => c.op === 'query' && c.table === 'step_up_challenges').at(-1).where).toBe("data->>'status' = ? AND data->>'expiresAt' < ?");
    expect((await challenges.listByRun('R1')).length).toBe(2);
  });
  it('validates inputs', async () => {
    const { svc } = await setup();
    await expect(svc.issue({ ...req, method: 'email' })).rejects.toMatchObject({ code: 'invalid_challenge' });
    await expect(svc.issue({ ...req, ts: 'yesterday' })).rejects.toMatchObject({ code: 'invalid_challenge' });
    await expect(svc.resolve('CHL-0000000000000000', 'PASSED', at(1))).rejects.toMatchObject({ code: 'unknown_challenge' });
    await expect(svc.resolve(challengeIdFor('E1'), 'MAYBE', at(1))).rejects.toMatchObject({ code: 'invalid_outcome' });
  });
});
