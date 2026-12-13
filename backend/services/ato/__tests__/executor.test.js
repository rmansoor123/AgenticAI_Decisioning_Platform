// Action executor (R2, R8; plan ATO-2 rulings 7, 8, 10, 11, 16): spec §7 mode semantics, TS-ATO-LOCK never automatic,
// deterministic ids (idempotency + dedupe), payout hold 72 h, cases, audit (individual + would-have rollup), no PII.
// Controller rulings: H1 (rollup key `revoke`), step-up only at block (no session mutation otherwise), m3 (expiry scan not
// crowded by extended holds), m4 (OUTCOMES defined once).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { SessionStore } from '../../../agents/core/account-security/sessions.js';
import { StepUpStore, StepUpService } from '../../../agents/core/account-security/step-up.js';
import { sanitizeAuditEvent, AUDIT_EVENT_TYPES } from '../../../agents/core/safety/governance/audit-log.js';
import { IdentityStore } from '../identity-store.js';
import { PayoutHoldStore, HOLD_TTL_MS, holdIdFor, MAX_EXTENSION_MS } from '../payout-holds.js';
import { ActionExecutor, actionIdFor, dedupeKeyFor, ROLLUP_MAX, ROLLUP_EVERY_MS, OUTCOMES } from '../executor.js';
import { ACTION_RULES } from '../decide.js';

const RUN = 'SIM-7-EX';
const TS = '2026-12-10T10:00:00.000Z';
const rule = (action) => ACTION_RULES.rules.find(r => r.action === action);
const event = (over = {}) => ({ eventId: 'AEV-EX-000001', type: 'BANK_CHANGED', sellerId: 'SLR-E1', sessionId: 'SES-EX-1', ts: TS, amount: null, runId: RUN, simulated: true, ...over });
const decision = (over = {}) => ({ score: 84, effectiveBand: 'high', chain: { stage: 'CASHOUT_SETUP', score: 75, startedAt: TS }, reasonCodes: ['event_high', 'stage_cashout_setup', 'factor_device_new'], agentReview: null, weightsVersion: 'ato-weights-v4', ...over });
const PII = /198\.19|UA-SECRET|example\.test|btok_|\+1-555|phishing|sim_swap|hijack|fatigue|stuffing/;
let db, audit, registry, modes, ex, sessions, identities, issued, now;
// Controller ruling (Task 7 re-review): null controls with a registry present = kill switch ON, so every executor built
// with a registry gets readable controls with the switch off unless the test is about the kill switch.
const CONTROLS_OFF = Object.freeze({ isKillSwitchOn: () => false });

beforeEach(async () => {
  db = fakeQueryDb();
  audit = { record: vi.fn() };
  modes = {};
  now = Date.parse('2026-12-10T10:00:05.000Z');
  registry = { get: (id) => ({ policyId: id, mode: modes[id] ?? 'shadow', version: 3 }) };
  sessions = new SessionStore({ getDb: () => db, accountField: 'sellerId' });
  identities = new IdentityStore({ getDb: () => db });
  await identities.provision({ sellerId: 'SLR-E1', email: 'slr-e1@example.test', phone: '+1-555-0100', mfa: { enabled: true, method: 'push', enrolledAt: TS }, bank: { token: 'btok_secret_000001', last4: '1111' }, state: 'ACTIVE', runId: RUN, simulated: true });
  await sessions.save({ sessionId: 'SES-EX-1', sellerId: 'SLR-E1', status: 'ACTIVE', createdAt: TS, lastSeenAt: TS, ip: '198.19.0.7', userAgent: 'UA-SECRET', runId: RUN, simulated: true });
  issued = [];
  ex = new ActionExecutor({
    getDb: () => db, getRegistry: () => registry, getAudit: () => audit, getControls: () => CONTROLS_OFF, sessions, identities,
    stepUp: new StepUpService({ challenges: new StepUpStore({ getDb: () => db, accountField: 'sellerId' }), sessions }),
    holds: new PayoutHoldStore({ getDb: () => db }), clock: () => now, log: vi.fn(),
    onChallengeIssued: async (c) => { issued.push(c.challengeId); }
  });
});
const rows = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const auditTypes = () => audit.record.mock.calls.map(([e]) => e.type);

describe('watch in shadow (ATO-3 ruling 11)', () => {
  it('a watched sensitive change records a would_have step-up with watchVersion and effectiveBand; raw score and weightsVersion unchanged', async () => {
    const r = await ex.execute({ rule: rule('STEP_UP'), event: event({ type: 'EMAIL_CHANGED' }), decision: decision({ score: 5, effectiveBand: 'grey', watchVersion: 'ato-watch-v1', reasonCodes: ['event_low', 'watch_active', 'watch_boost'] }) });
    expect(r).toMatchObject({ mode: 'shadow', action: 'STEP_UP', outcome: 'would_have', score: 5, effectiveBand: 'grey', weightsVersion: 'ato-weights-v4', watchVersion: 'ato-watch-v1' });
    expect(r.reasonCodes).toEqual(expect.arrayContaining(['watch_active', 'watch_boost']));
    expect(rows('step_up_challenges')).toEqual([]);
    const unwatched = await ex.execute({ rule: rule('STEP_UP'), event: event({ eventId: 'AEV-EX-000002', sessionId: 'SES-EX-2', type: 'EMAIL_CHANGED' }), decision: decision({ score: 5, effectiveBand: 'grey' }) });
    expect(unwatched.watchVersion).toBeNull();
  });
});

describe('shadow (the only live mode in ATO-2)', () => {
  it('records the would-have action with every required field and touches nothing else', async () => {
    const r = await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(r).toMatchObject({ policyId: 'TS-ATO-REVOKE-SESSION', policyVersion: 3, mode: 'shadow', action: 'REVOKE_SESSION', outcome: 'would_have', sellerId: 'SLR-E1', sessionId: 'SES-EX-1', eventId: 'AEV-EX-000001', eventType: 'BANK_CHANGED', score: 84, effectiveBand: 'high', chainScore: 75, killChainStage: 'CASHOUT_SETUP', killChainVersion: 'kill-chain-v2', weightsVersion: 'ato-weights-v4', caseId: null, holdId: null, challengeId: null, ts: TS, decidedAt: '2026-12-10T10:00:05.000Z', runId: RUN, simulated: true });
    expect(r.reasonCodes).toEqual(['event_high', 'stage_cashout_setup', 'factor_device_new']);
    expect(r.actionId).toBe(actionIdFor('TS-ATO-REVOKE-SESSION', 'session:SES-EX-1'));
    expect(r.actionId).toMatch(/^ACT-[0-9a-f]{20}$/);
    expect(rows('ato_actions')).toEqual([r]);
    expect(rows('cases')).toEqual([]);
    expect(rows('ato_payout_holds')).toEqual([]);
    expect(rows('step_up_challenges')).toEqual([]);
    expect((await sessions.get('SES-EX-1')).status).toBe('ACTIVE');
    expect(audit.record).not.toHaveBeenCalled();   // shadow records go into the rollup
    expect(JSON.stringify(r)).not.toMatch(PII);
  });
  it('step-up in shadow, flag and escalate never touches the session row or issues a challenge', async () => {
    const before = structuredClone(await sessions.get('SES-EX-1'));
    for (const [i, mode] of ['shadow', 'flag', 'escalate'].entries()) {
      modes['TS-ATO-STEP-UP'] = mode;
      const r = await ex.execute({ rule: rule('STEP_UP'), event: event({ sessionId: `SES-EX-${i + 1}`, eventId: `AEV-EX-00010${i}` }), decision: decision() });
      expect(r.outcome).toBe({ shadow: 'would_have', flag: 'flagged', escalate: 'case_opened' }[mode]);
      expect(r.challengeId).toBeNull();
    }
    expect(await sessions.get('SES-EX-1')).toEqual(before);
    expect(rows('auth_sessions')).toEqual([before]);
    expect(rows('step_up_challenges')).toEqual([]);
    expect(issued).toEqual([]);
  });
  it('dedupes: one step-up / revoke per session, one hold per payout event, one lock per chain', async () => {
    expect(await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() })).not.toBeNull();
    expect(await ex.execute({ rule: rule('STEP_UP'), event: event({ eventId: 'AEV-EX-000002' }), decision: decision() })).toBeNull();
    expect(ex.stats.deduped).toBe(1);
    expect(dedupeKeyFor('PAYOUT_HOLD', { eventId: 'E9' })).toBe('event:E9');
    expect(dedupeKeyFor('LOCK', { sellerId: 'S', chainStartedAt: TS, eventId: 'E9' })).toBe(`chain:S:${TS}`);
    expect(dedupeKeyFor('STEP_UP', { eventId: 'E9', sessionId: null })).toBe('session:E9');
  });
  it('final fix m4: a shadow would-have never blocks the first applied action after a promotion (dedupe is per mode)', async () => {
    const shadow = await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() });
    expect(shadow.outcome).toBe('would_have');
    modes['TS-ATO-STEP-UP'] = 'block';
    const applied = await ex.execute({ rule: rule('STEP_UP'), event: event({ eventId: 'AEV-EX-000002' }), decision: decision() });
    expect(applied).toMatchObject({ outcome: 'applied', mode: 'block' });
    expect(applied.challengeId).toMatch(/\S/);
    expect(applied.actionId).not.toBe(shadow.actionId);
    expect(await ex.execute({ rule: rule('STEP_UP'), event: event({ eventId: 'AEV-EX-000003' }), decision: decision() })).toBeNull();   // still one per session at block
    expect(rows('ato_actions').map(r => r.outcome).sort()).toEqual(['applied', 'would_have']);
    expect(rows('step_up_challenges')).toHaveLength(1);
    // the shadow id is unchanged (existing records keep their ids)
    expect(shadow.actionId).toBe(actionIdFor('TS-ATO-STEP-UP', 'session:SES-EX-1'));
  });
  it('re-review R1: dedupe is per outcome: LOCK escalate -> block opens one CRITICAL case; STEP-UP escalate -> block still applies once', async () => {
    modes['TS-ATO-LOCK'] = 'escalate';
    const first = await ex.execute({ rule: rule('LOCK'), event: event(), decision: decision() });
    expect(first.outcome).toBe('case_opened');
    modes['TS-ATO-LOCK'] = 'block';
    expect(await ex.execute({ rule: rule('LOCK'), event: event({ eventId: 'AEV-EX-000020' }), decision: decision() })).toBeNull();
    expect(rows('cases').filter(c => c.recommendedAction === 'LOCK')).toHaveLength(1);
    modes['TS-ATO-STEP-UP'] = 'escalate';
    expect((await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() })).outcome).toBe('case_opened');
    modes['TS-ATO-STEP-UP'] = 'block';
    expect((await ex.execute({ rule: rule('STEP_UP'), event: event({ eventId: 'AEV-EX-000021' }), decision: decision() })).outcome).toBe('applied');
    expect(await ex.execute({ rule: rule('STEP_UP'), event: event({ eventId: 'AEV-EX-000022' }), decision: decision() })).toBeNull();
  });
  it('final fix m5/m6: LOCK dedupes on the stable chain key (not the moving startedAt); records carry the chain config version', async () => {
    const d1 = decision({ chain: { stage: 'CASHOUT_SETUP', score: 75, startedAt: TS, key: TS, version: 'kill-chain-v9' } });
    const first = await ex.execute({ rule: rule('LOCK'), event: event(), decision: d1 });
    expect(first.killChainVersion).toBe('kill-chain-v9');
    // a late, older ACCESS moved startedAt earlier; the key did not move -> same chain, no second LOCK
    const d2 = decision({ chain: { stage: 'CASHOUT', score: 90, startedAt: '2026-12-10T09:00:00.000Z', key: TS, version: 'kill-chain-v9' } });
    expect(await ex.execute({ rule: rule('LOCK'), event: event({ eventId: 'AEV-EX-000009', type: 'PAYOUT_REQUESTED' }), decision: d2 })).toBeNull();
    expect(rows('ato_actions').filter(r => r.policyId === 'TS-ATO-LOCK')).toHaveLength(1);
    expect(dedupeKeyFor('LOCK', { sellerId: 'S', chainKey: 'K', chainStartedAt: TS, eventId: 'E9' })).toBe('chain:S:K');
  });
  it('rolls would-have records up into one audit entry per 200 records (and on flush), counts only; survives the sanitizer', async () => {
    for (let i = 0; i < ROLLUP_MAX; i++) await ex.execute({ rule: rule('PAYOUT_HOLD'), event: event({ eventId: `AEV-EX-${String(i + 10).padStart(6, '0')}`, type: 'PAYOUT_REQUESTED', amount: 100 }), decision: decision() });
    expect(auditTypes()).toEqual(['account_security.would_have_rollup']);
    const [e] = audit.record.mock.calls[0];
    expect(e.summary).toMatchObject({ total: 200, payoutHold: 200, stepUp: 0, revoke: 0, lock: 0 });
    expect(Object.keys(e.summary).filter(k => /session/i.test(k))).toEqual([]);
    expect(sanitizeAuditEvent(e).summary).toEqual(e.summary);
    await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    await ex.execute({ rule: rule('LOCK'), event: event(), decision: decision() });
    ex.flushRollup();
    const second = audit.record.mock.calls[1][0];
    expect(second.summary).toMatchObject({ total: 2, lock: 1, revoke: 1 });
    expect(sanitizeAuditEvent(second).summary).toEqual(second.summary);
    expect(sanitizeAuditEvent(second).summary.revoke).toBe(1);
    ex.flushRollup();
    expect(audit.record).toHaveBeenCalledTimes(2);   // nothing pending: no empty entry
  });
  it('flushes the rollup when the window is older than 5 minutes', async () => {
    await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() });
    expect(audit.record).not.toHaveBeenCalled();
    expect(ex.status().rollupPending).toBe(1);
    now += ROLLUP_EVERY_MS;
    await ex.execute({ rule: rule('STEP_UP'), event: event({ sessionId: 'SES-EX-9', eventId: 'AEV-EX-000009' }), decision: decision() });
    expect(audit.record.mock.calls[0][0].summary).toMatchObject({ total: 2, stepUp: 2 });
    expect(ex.status().rollupPending).toBe(0);
  });
});

describe('promoted modes (unit tests only; promotions are the user\'s)', () => {
  it('flag records and alerts through the audit log; the summary survives the sanitizer intact', async () => {
    modes['TS-ATO-STEP-UP'] = 'flag';
    const r = await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() });
    expect(r.outcome).toBe('flagged');
    const [e] = audit.record.mock.calls[0];
    expect(e).toMatchObject({ type: 'account_security.action_flagged', actor: 'ato-prevention', subject: { kind: 'account', id: 'SLR-E1' }, refs: [r.actionId, r.eventId] });
    expect(sanitizeAuditEvent(e).summary).toEqual(e.summary);
    expect(sanitizeAuditEvent(e).refs).toEqual(e.refs);
    expect(Object.keys(e.summary).sort()).toEqual(['action', 'chainScore', 'effectiveBand', 'killChainVersion', 'mode', 'outcome', 'policyId', 'policyVersion', 'reasonCodes', 'score', 'stage', 'weightsVersion']);
    expect(JSON.stringify(e)).not.toMatch(PII);
  });
  it('escalate opens an account_security case with the recommended action and no PII', async () => {
    modes['TS-ATO-REVOKE-SESSION'] = 'escalate';
    const r = await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(r.outcome).toBe('case_opened');
    const [c] = rows('cases');
    expect(c).toMatchObject({ caseId: r.caseId, type: 'account_security', checkpoint: 'ATO_ACTION', status: 'OPEN', priority: 'HIGH', sellerId: 'SLR-E1', entityId: r.eventId, entityType: 'AUTH_EVENT', recommendedAction: 'REVOKE_SESSION', policyId: 'TS-ATO-REVOKE-SESSION', policyVersion: 3, mode: 'escalate', actionId: r.actionId, agentId: 'ATO_PREVENTION', riskScore: 84, weightsVersion: 'ato-weights-v4', killChainStage: 'CASHOUT_SETUP', killChainVersion: 'kill-chain-v2' });
    expect(c.reasonCodes).toEqual(r.reasonCodes);
    expect(JSON.stringify(c)).not.toMatch(PII);
    expect((await sessions.get('SES-EX-1')).status).toBe('ACTIVE');   // escalate never applies
    expect(auditTypes()).toEqual(['account_security.case_opened']);
    expect(audit.record.mock.calls[0][0].refs).toEqual([r.actionId, r.eventId, r.caseId]);
  });
  it('block applies step-up (enrolled method), revoke and hold; each is audited', async () => {
    for (const p of ['TS-ATO-STEP-UP', 'TS-ATO-REVOKE-SESSION', 'TS-ATO-PAYOUT-HOLD']) modes[p] = 'block';
    const s = await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() });
    expect(s).toMatchObject({ outcome: 'applied', challengeId: expect.stringMatching(/^CHL-/) });
    expect(rows('step_up_challenges')).toEqual([expect.objectContaining({ method: 'push', status: 'ISSUED', sessionId: 'SES-EX-1' })]);
    expect(await sessions.get('SES-EX-1')).toMatchObject({ stepUpRequired: true, stepUpChallengeId: s.challengeId });
    expect(issued).toEqual([s.challengeId]);
    const v = await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(v.outcome).toBe('applied');
    expect(await sessions.get('SES-EX-1')).toMatchObject({ status: 'REVOKED', revokedReason: 'ato_policy', revokedAt: TS });
    const h = await ex.execute({ rule: rule('PAYOUT_HOLD'), event: event({ eventId: 'AEV-EX-000003', type: 'PAYOUT_REQUESTED', amount: 4200 }), decision: decision() });
    expect(h.holdId).toBe(holdIdFor('AEV-EX-000003'));
    const [hold] = rows('ato_payout_holds');
    expect(hold).toMatchObject({ holdId: h.holdId, status: 'HELD', amount: 4200, heldAt: TS, expiresAt: new Date(Date.parse(TS) + HOLD_TTL_MS).toISOString(), extendedUntil: null, caseId: null, runId: RUN, actionId: h.actionId, policyId: 'TS-ATO-PAYOUT-HOLD', policyVersion: 3, mode: 'block', score: 84, weightsVersion: 'ato-weights-v4', killChainStage: 'CASHOUT_SETUP', killChainVersion: 'kill-chain-v2', reasonCodes: h.reasonCodes });
    expect(rows('payouts')).toEqual([]);   // never the live payouts table
    expect(auditTypes()).toEqual(['account_security.action_applied', 'account_security.action_applied', 'account_security.payout_hold_changed', 'account_security.action_applied']);
    for (const [e] of audit.record.mock.calls) expect(sanitizeAuditEvent(e).summary).toEqual(e.summary);
  });
  it('block step-up falls back to sms when MFA is not enrolled; a throwing responder only adds a reason code', async () => {
    modes['TS-ATO-STEP-UP'] = 'block';
    await db.update('seller_identities', 'seller_id', 'SLR-E1', { ...(await identities.get('SLR-E1')), mfa: { enabled: false } });
    const bad = new ActionExecutor({ getDb: () => db, getRegistry: () => registry, getAudit: () => audit, getControls: () => CONTROLS_OFF, sessions, identities,
      stepUp: new StepUpService({ challenges: new StepUpStore({ getDb: () => db, accountField: 'sellerId' }), sessions }), holds: null, clock: () => now, log: vi.fn(),
      onChallengeIssued: async () => { throw Object.assign(new Error('x slr-e1@example.test'), { code: 'EResp' }); } });
    const r = await bad.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() });
    expect(r.outcome).toBe('applied');
    expect(rows('step_up_challenges')[0].method).toBe('sms');
    expect(r.reasonCodes).toContain('responder_error_eresp');
    expect(JSON.stringify(r)).not.toMatch(PII);
  });
  it('TS-ATO-LOCK is never automatic: at block it opens a CRITICAL case and changes no account state', async () => {
    modes['TS-ATO-LOCK'] = 'block';
    const before = { identity: structuredClone(await identities.get('SLR-E1')), session: structuredClone(await sessions.get('SES-EX-1')) };
    const r = await ex.execute({ rule: rule('LOCK'), event: event(), decision: decision() });
    expect(r).toMatchObject({ mode: 'block', outcome: 'case_opened' });
    expect(r.reasonCodes).toContain('lock_never_automatic');
    expect(rows('cases')).toEqual([expect.objectContaining({ priority: 'CRITICAL', recommendedAction: 'LOCK', type: 'account_security' })]);
    expect(await identities.get('SLR-E1')).toEqual(before.identity);
    expect(await sessions.get('SES-EX-1')).toEqual(before.session);
    expect(rows('ato_payout_holds')).toEqual([]);
    expect(rows('step_up_challenges')).toEqual([]);
  });
  it('TS-ATO-LOCK at escalate also opens a CRITICAL case; at flag/shadow no case', async () => {
    modes['TS-ATO-LOCK'] = 'escalate';
    const r = await ex.execute({ rule: rule('LOCK'), event: event(), decision: decision() });
    expect(r.outcome).toBe('case_opened');
    expect(r.reasonCodes).toContain('lock_never_automatic');
    expect(rows('cases')[0]).toMatchObject({ priority: 'CRITICAL', recommendedAction: 'LOCK' });
    expect((await identities.get('SLR-E1')).state).toBe('ACTIVE');
    modes['TS-ATO-LOCK'] = 'flag';
    const f = await ex.execute({ rule: rule('LOCK'), event: event(), decision: decision({ chain: { stage: 'CASHOUT', score: 90, startedAt: '2026-12-10T09:00:00.000Z' } }) });
    expect(f.outcome).toBe('flagged');
    expect(rows('cases')).toHaveLength(1);
  });
  it('redelivery of the identical decision at block (hold, step-up, revoke) and escalate (lock) duplicates nothing', async () => {
    for (const p of ['TS-ATO-STEP-UP', 'TS-ATO-REVOKE-SESSION', 'TS-ATO-PAYOUT-HOLD']) modes[p] = 'block';
    modes['TS-ATO-LOCK'] = 'escalate';
    const pay = event({ eventId: 'AEV-EX-000300', type: 'PAYOUT_REQUESTED', amount: 900 });
    const calls = [['PAYOUT_HOLD', pay], ['STEP_UP', pay], ['REVOKE_SESSION', pay], ['LOCK', pay]];
    const first = [];
    for (const [a, e] of calls) first.push(await ex.execute({ rule: rule(a), event: e, decision: decision() }));
    expect(first.map(r => r.outcome)).toEqual(['applied', 'applied', 'applied', 'case_opened']);
    const snapshot = { actions: rows('ato_actions'), holds: rows('ato_payout_holds'), cases: rows('cases'), challenges: rows('step_up_challenges'), sessions: rows('auth_sessions'), audit: audit.record.mock.calls.length, issued: [...issued] };
    for (const [a, e] of calls) expect(await ex.execute({ rule: rule(a), event: e, decision: decision() })).toBeNull();
    expect(ex.stats.deduped).toBe(4);
    expect(rows('ato_actions')).toEqual(snapshot.actions);
    expect(rows('ato_payout_holds')).toHaveLength(1);
    expect(rows('ato_payout_holds')).toEqual(snapshot.holds);
    expect(rows('cases')).toHaveLength(1);
    expect(rows('cases')).toEqual(snapshot.cases);
    expect(rows('step_up_challenges')).toHaveLength(1);
    expect(rows('step_up_challenges')).toEqual(snapshot.challenges);
    expect(rows('auth_sessions')).toEqual(snapshot.sessions);
    expect(audit.record).toHaveBeenCalledTimes(snapshot.audit);
    expect(auditTypes()).toEqual(['account_security.payout_hold_changed', 'account_security.action_applied', 'account_security.action_applied', 'account_security.action_applied', 'account_security.case_opened']);
    expect(issued).toEqual(snapshot.issued);
    ex.flushRollup();
    expect(audit.record).toHaveBeenCalledTimes(snapshot.audit);   // deduped redeliveries never enter the rollup
  });
  it('every outcome is one of OUTCOMES and is counted', async () => {
    const seen = new Set();
    for (const [i, mode] of ['shadow', 'flag', 'escalate', 'block'].entries()) {
      modes['TS-ATO-PAYOUT-HOLD'] = mode;
      const r = await ex.execute({ rule: rule('PAYOUT_HOLD'), event: event({ eventId: `AEV-EX-00020${i}`, type: 'PAYOUT_REQUESTED', amount: 5 }), decision: decision() });
      seen.add(r.outcome);
    }
    expect([...seen].sort()).toEqual([...OUTCOMES].sort());
    expect(Object.isFrozen(OUTCOMES)).toBe(true);
    expect(ex.stats).toMatchObject({ decided: 4, wouldHave: 1, flagged: 1, casesOpened: 1, applied: 1 });
  });
});

describe('fail-safe and isolation', () => {
  it('no registry -> shadow with reason registry_unavailable; draft/retired -> no record', async () => {
    const noReg = new ActionExecutor({ getDb: () => db, getRegistry: () => null, getAudit: () => audit, sessions, identities, stepUp: null, holds: new PayoutHoldStore({ getDb: () => db }), log: vi.fn() });
    const r = await noReg.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(r).toMatchObject({ mode: 'shadow', outcome: 'would_have', policyVersion: null });
    expect(r.reasonCodes).toContain('registry_unavailable');
    modes['TS-ATO-STEP-UP'] = 'draft';
    expect(await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() })).toBeNull();
    modes['TS-ATO-STEP-UP'] = 'retired';
    expect(await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() })).toBeNull();
    expect(ex.stats.policyOff).toBe(2);
  });
  it('an unknown mode never applies: would-have with reason unknown_mode', async () => {
    modes['TS-ATO-REVOKE-SESSION'] = 'enforce';
    const r = await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(r).toMatchObject({ outcome: 'would_have' });
    expect(r.reasonCodes).toContain('unknown_mode');
    expect((await sessions.get('SES-EX-1')).status).toBe('ACTIVE');
  });
  it('kill switch on -> shadow (reason kill_switch) even for a block policy; unreadable controls count as kill switch ON', async () => {
    modes['TS-ATO-REVOKE-SESSION'] = 'block';
    const mk = (getControls) => new ActionExecutor({ getDb: () => db, getRegistry: () => registry, getAudit: () => audit, getControls, sessions, identities, stepUp: null, holds: null, clock: () => now, log: vi.fn() });
    const r = await mk(() => ({ isKillSwitchOn: () => true })).execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(r).toMatchObject({ mode: 'shadow', outcome: 'would_have', policyVersion: 3 });
    expect(r.reasonCodes).toContain('kill_switch');
    expect((await sessions.get('SES-EX-1')).status).toBe('ACTIVE');
    const unreadable = [
      undefined,                                                     // no getControls given at all (constructor default)
      () => null,                                                    // no controls while a registry is present (ruling)
      () => undefined,                                               // getter returns nothing
      () => ({ isKillSwitchOn: () => { throw new Error('x'); } }),   // method throws
      () => ({}),                                                    // no isKillSwitchOn
      () => ({ isKillSwitchOn: true }),                              // not a function
      () => { throw new Error('getter down'); }                      // getter throws
    ];
    for (const [i, getControls] of unreadable.entries()) {
      const t = await mk(getControls).execute({ rule: rule('REVOKE_SESSION'), event: event({ sessionId: `SES-KS-${i}`, eventId: `AEV-KS-00000${i}` }), decision: decision() });
      expect(t).toMatchObject({ mode: 'shadow', outcome: 'would_have' });
      expect(t.reasonCodes).toContain('kill_switch');
    }
    expect((await sessions.get('SES-EX-1')).status).toBe('ACTIVE');
    // readable controls with the switch off -> the registry mode stands
    await sessions.save({ ...(await sessions.get('SES-EX-1')), sessionId: 'SES-EX-OFF' });
    const off = await mk(() => ({ isKillSwitchOn: () => false })).execute({ rule: rule('REVOKE_SESSION'), event: event({ sessionId: 'SES-EX-OFF', eventId: 'AEV-EX-000OFF' }), decision: decision() });
    expect(off).toMatchObject({ mode: 'block', outcome: 'applied' });
    expect((await sessions.get('SES-EX-OFF')).status).toBe('REVOKED');
    expect((await sessions.get('SES-EX-1')).status).toBe('ACTIVE');
  });
  it('a failing write is counted and logged by code only; a throwing audit never breaks the action', async () => {
    const log = vi.fn();
    const broken = { ...db, getById: async () => null, insert: async () => { throw Object.assign(new Error('boom slr-e1@example.test'), { code: 'EX_WRITE' }); } };
    const bad = new ActionExecutor({ getDb: () => broken, getRegistry: () => registry, getAudit: () => audit, getControls: () => CONTROLS_OFF, sessions, identities, stepUp: null, holds: null, log });
    expect(await bad.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() })).toBeNull();
    expect(bad.stats).toMatchObject({ failed: 1, lastFailureCode: 'EX_WRITE' });
    expect(log).toHaveBeenCalledWith('[ato] action TS-ATO-REVOKE-SESSION failed for AEV-EX-000001: EX_WRITE');
    modes['TS-ATO-REVOKE-SESSION'] = 'flag';
    audit.record = () => { throw new Error('audit down'); };
    expect((await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() })).outcome).toBe('flagged');
    audit.record = () => Promise.reject(new Error('audit down async'));
    modes['TS-ATO-STEP-UP'] = 'flag';
    expect((await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() })).outcome).toBe('flagged');
  });
  it('a throwing getAudit after the action is written never changes the outcome; the audit failure is counted separately', async () => {
    modes['TS-ATO-REVOKE-SESSION'] = 'block';
    const log = vi.fn();
    const ex2 = new ActionExecutor({ getDb: () => db, getRegistry: () => registry, getAudit: () => { throw new Error('getter down slr-e1@example.test'); }, getControls: () => CONTROLS_OFF, sessions, identities, stepUp: null, holds: null, clock: () => now, log });
    const r = await ex2.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(r.outcome).toBe('applied');
    expect((await sessions.get('SES-EX-1')).status).toBe('REVOKED');
    expect(rows('ato_actions')).toEqual([r]);
    expect(ex2.stats).toMatchObject({ applied: 1, failed: 0, auditFailed: 1 });
    // the would-have rollup flush is isolated too
    await ex2.execute({ rule: rule('STEP_UP'), event: event({ sessionId: 'SES-EX-7', eventId: 'AEV-EX-000777' }), decision: decision() });
    expect(() => ex2.flushRollup()).not.toThrow();
    expect(ex2.stats).toMatchObject({ failed: 0, auditFailed: 2 });
    expect(ex2.status().rollupPending).toBe(0);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(PII);
  });
  it('the five account_security audit types exist (additive)', () => {
    for (const t of ['account_security.action_applied', 'account_security.action_flagged', 'account_security.case_opened', 'account_security.payout_hold_changed', 'account_security.would_have_rollup']) expect(AUDIT_EVENT_TYPES).toContain(t);
    expect(AUDIT_EVENT_TYPES).toContain('policy.promoted');
  });
});

describe('PayoutHoldStore', () => {
  const mk = (holds, eventId) => holds.create({ sellerId: 'SLR-E1', eventId, amount: 10, ts: TS, runId: RUN, simulated: true, actionId: `ACT-${eventId}`, policyVersion: 1 });
  const store = () => new PayoutHoldStore({ getDb: () => db, clock: () => now });
  const caseIdOf = (n) => `CASE-ATO-${String(n).padStart(12, '0')}`;
  const seedCase = async (n, over = {}) => { const caseId = caseIdOf(n); await db.insert('cases', 'case_id', caseId, { caseId, type: 'account_security', sellerId: 'SLR-E1', status: 'OPEN', ...over }); return caseId; };
  it('Minor 3: extend needs a well-formed id of an existing account_security case of the same seller, and at most 30 days from now', async () => {
    const holds = store();
    const h = await mk(holds, 'E-M3');
    const ok = await seedCase(1);
    const reject = (until, caseId, reason) => expect(holds.extend(h.hold.holdId, until, { caseId })).rejects.toMatchObject({ code: 'invalid_hold_change', reason });
    await reject('2026-12-20T00:00:00.000Z', 'CASE-ATO-1', 'case_id_format');
    await reject('2026-12-20T00:00:00.000Z', 'x'.repeat(5), 'case_id_format');
    await reject('2026-12-20T00:00:00.000Z', caseIdOf(2), 'case_not_found');
    await reject('2026-12-20T00:00:00.000Z', await seedCase(3, { type: 'trust_safety' }), 'case_not_account_security');
    await reject('2026-12-20T00:00:00.000Z', await seedCase(4, { sellerId: 'SLR-OTHER' }), 'case_seller_mismatch');
    const cap = new Date(now + MAX_EXTENSION_MS).toISOString();
    await reject(new Date(now + MAX_EXTENSION_MS + 1).toISOString(), ok, 'extension_too_long');
    expect(MAX_EXTENSION_MS).toBe(30 * 24 * 3600 * 1000);
    expect((await holds.get(h.hold.holdId))).toMatchObject({ extendedUntil: null, caseId: null, expiresAt: h.hold.expiresAt });
    expect(await holds.extend(h.hold.holdId, cap, { caseId: ok })).toMatchObject({ extendedUntil: cap, caseId: ok, status: 'HELD' });
  });
  it('create is idempotent per event; extend keeps a hold past 72 h; expireDue releases due holds only', async () => {
    const holds = store();
    const c1 = await seedCase(1);
    const a = await mk(holds, 'E1');
    expect(a.created).toBe(true);
    expect((await mk(holds, 'E1')).created).toBe(false);
    const b = await mk(holds, 'E2');
    await holds.extend(b.hold.holdId, '2026-12-20T00:00:00.000Z', { caseId: c1 });
    const due = await holds.expireDue('2026-12-14T00:00:00.000Z');
    expect(due.map(h => [h.holdId, h.status, h.releaseReason])).toEqual([[a.hold.holdId, 'EXPIRED', 'expired']]);
    expect((await holds.get(b.hold.holdId))).toMatchObject({ status: 'HELD', extendedUntil: '2026-12-20T00:00:00.000Z', caseId: c1, initialExpiresAt: b.hold.expiresAt });
    await expect(holds.extend(b.hold.holdId, '2026-12-01T00:00:00.000Z', { caseId: c1 })).rejects.toMatchObject({ code: 'invalid_hold_change' });
    await expect(holds.extend(b.hold.holdId, '2026-12-30T00:00:00.000Z', {})).rejects.toMatchObject({ code: 'invalid_hold_change' });
    expect((await holds.release(b.hold.holdId, 'analyst_release', '2026-12-15T00:00:00.000Z')).status).toBe('RELEASED');
    await expect(holds.release(b.hold.holdId, 'again', '2026-12-15T00:00:00.000Z')).rejects.toMatchObject({ code: 'invalid_hold_change' });
    expect(db.calls.filter(c => c.op === 'query' && c.table === 'ato_payout_holds').at(-1).where).toBe("data->>'status' = ? AND data->>'expiresAt' < ?");
  });
  it('an extended hold expires once its extension has passed', async () => {
    const holds = store();
    const b = await mk(holds, 'E3');
    await holds.extend(b.hold.holdId, '2026-12-20T00:00:00.000Z', { caseId: await seedCase(2) });
    expect(await holds.expireDue('2026-12-19T23:59:59.999Z')).toEqual([]);
    expect((await holds.expireDue('2026-12-20T00:00:00.001Z')).map(h => h.holdId)).toEqual([b.hold.holdId]);
  });
  it('m3: more extended holds than the page size never crowd a due hold out of the expiry scan', async () => {
    const holds = store();
    const due = await mk(holds, 'E-DUE');   // oldest row: last in a newest-first page
    for (let i = 0; i < 12; i++) {
      const h = await mk(holds, `E-EXT-${i}`);
      await holds.extend(h.hold.holdId, '2026-12-30T00:00:00.000Z', { caseId: await seedCase(100 + i) });
    }
    const out = await holds.expireDue('2026-12-14T00:00:00.000Z', 5);
    expect(out.map(h => h.holdId)).toEqual([due.hold.holdId]);
    expect(rows('ato_payout_holds').filter(h => h.status === 'HELD')).toHaveLength(12);
  });
});
