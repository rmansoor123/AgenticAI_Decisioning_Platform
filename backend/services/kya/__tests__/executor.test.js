// plan K2 Task 2: the KYA executor. Mode semantics, forced shadow, first decision wins, a restriction is only ever recommended,
// and no identity value in a row, an audit entry or a log line.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { createKyaStores } from '../stores.js';
import { KYA_ACTIONS_CONFIG, selectKyaActions } from '../actions.js';
import { KYA_PACK, KYA_POLICY_IDS as P } from '../policies/kya-pack.js';
import { KyaExecutor, ROLLUP_MAX, ROLLUP_EVERY_MS } from '../executor.js';
import { actionIdFor } from '../ids.js';

const NOW = Date.parse('2026-12-24T12:00:05.000Z');
const OPERATOR = 'KOP-ABCDEFGHIJKLMNOP';
const CONFIG = { ...KYA_ACTIONS_CONFIG, reviewFromLevel: 2 };
const IDENTITY = { agentId: 'KAG-SECRETAGENTAAAAA', keyRef: 'KKY-SECRETKEYAAAAAAA', mandateId: 'KMD-SECRETMANDATEAAA', principalHash: 'prh_secret', principalMask: 'BYR-…GHIJ', counterparty: 'SLR-SECRET', amountCents: 987654 };
const verification = (over = {}) => ({ verificationId: 'KVR-ABCDEFGHIJKLMNOP', requestId: 'KRQ-ABCDEFGHIJKLMNOP', checkoutId: 'CHK-ABCDEFGHIJKLMNOP', ts: '2026-12-24T12:00:00.000Z', result: 'verified', codes: ['reservation_ok'], operatorId: OPERATOR, hijack: { level: 0, signals: [] }, runId: 'KSIM-1_20261224T1200', simulated: true, ...IDENTITY, ...over });
const INVALID = verification({ result: 'invalid', codes: ['replay'], hijack: { level: 3, signals: ['page_injection', 'category_outside_agent'] } });
const UNVERIFIED = verification({ result: 'unverified', codes: ['unknown_key'] });
const pick = (v, operatorFailures = 0) => selectKyaActions(v, { operatorFailures }, CONFIG);
const registry = (mode, over = {}) => ({ get: vi.fn((id) => { const p = KYA_PACK.policies.find(x => x.policyId === id); return p ? { ...p, mode: over[id] ?? mode, version: 2 } : null; }) });
const OFF = { isKillSwitchOn: () => false };
function make({ mode = 'shadow', over = {}, controls = OFF, reg, db = fakeQueryDb(), clock = () => NOW, ...rest } = {}) {
  const audit = { record: vi.fn(async () => {}) };
  const logs = [];
  const ex = new KyaExecutor({ stores: createKyaStores({ getDb: () => db }), getRegistry: () => (reg === undefined ? registry(mode, over) : reg), getControls: () => controls, getAudit: () => audit, clock, log: (m) => logs.push(m), ...rest });
  return { ex, db, audit, logs, rows: () => [...(db.tables.get('kya_actions')?.values() ?? [])].map(r => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data)) };
}
const run = (t, v = INVALID, failures = 5) => t.ex.decide({ verification: v, picked: pick(v, failures) });
const byPolicy = (actions) => Object.fromEntries(actions.map(a => [a.policyId, a.outcome]));

describe('six modes', () => {
  it.each([['shadow', 'would_have'], ['flag', 'flagged'], ['escalate', 'review_queued']])('%s records %s for every policy and never changes the decision', async (mode, outcome) => {
    for (const v of [INVALID, UNVERIFIED]) {
      const t = make({ mode });
      const { actions, decision } = await run(t, v);
      expect(actions).toHaveLength(pick(v, 5).length);
      for (const a of actions) expect(a).toMatchObject({ mode, outcome, fallback: null, policyVersion: 2 });
      expect(decision).toBe('submit');
      expect(t.rows()).toHaveLength(actions.length);
    }
  });
  it('block executes refuse, confirm and review; a restriction is only queued for a person', async () => {
    const t = make({ mode: 'block' });
    const { actions, decision } = await run(t);
    expect(byPolicy(actions)).toEqual({ [P.REFUSE]: 'executed', [P.REVIEW]: 'executed', [P.RESTRICT]: 'review_queued' });
    expect(decision).toBe('refuse');
    expect(await run(make({ mode: 'block' }), UNVERIFIED)).toMatchObject({ decision: 'confirm', actions: [{ policyId: P.STEPUP, outcome: 'executed' }] });
  });
  it.each(['draft', 'retired'])('%s writes no row, also with the kill switch on', async (mode) => {
    for (const controls of [OFF, { isKillSwitchOn: () => true }]) {
      const t = make({ mode, controls });
      expect(await run(t)).toEqual({ actions: [], decision: 'submit' });
      expect(t.rows()).toEqual([]);
      expect(t.ex.status().policyOff).toBe(3);
    }
  });
});

describe('decision', () => {
  const existing = { codes: ['reservation_existing'] };
  it('refuse > confirm > duplicate > submit', async () => {
    const decide = async (v, picked, mode = 'block') => (await make({ mode }).ex.decide({ verification: v, picked })).decision;
    const both = [...pick(UNVERIFIED), ...pick(INVALID)];
    expect(await decide(verification(existing), both)).toBe('refuse');
    expect(await decide(verification(existing), pick(UNVERIFIED))).toBe('confirm');
    expect(await decide(verification(existing), [])).toBe('duplicate');
    expect(await decide(verification(), [])).toBe('submit');
    expect(await decide(verification(existing), both, 'shadow')).toBe('duplicate');
  });
  it('an executed review still submits', async () => {
    const v = verification({ hijack: { level: 2, signals: ['page_injection'] } });
    expect(await run(make({ mode: 'block' }), v)).toMatchObject({ decision: 'submit', actions: [{ policyId: P.REVIEW, outcome: 'executed' }] });
  });
});

describe('forced shadow', () => {
  const boom = () => { throw new Error('boom'); };
  const MODES = ['shadow', 'flag', 'escalate', 'block'];
  it.each([
    ['no registry', { reg: null }, 'registry_unavailable'],
    ['a registry getter that throws', { getRegistry: boom }, 'registry_unreadable'],
    ['a registry whose get throws', { reg: { get: boom } }, 'registry_unreadable'],
    ['a policy that is not registered', { reg: { get: () => null } }, 'policy_not_registered'],
    ['the kill switch on', { controls: { isKillSwitchOn: () => true } }, 'kill_switch'],
    ['no controls', { controls: null }, 'kill_switch'],
    ['controls that throw', { controls: { isKillSwitchOn: boom } }, 'kill_switch'],
    ['a controls getter that throws', { getControls: boom }, 'kill_switch'],
    ['an answer that is not a boolean', { controls: { isKillSwitchOn: () => 'no' } }, 'kill_switch']
  ])('%s: would_have in every mode, and the checkout goes on', async (_n, opts, fallback) => {
    for (const mode of MODES) {
      const t = make({ mode, ...opts });
      const { actions, decision } = await run(t);
      expect(actions).toHaveLength(3);
      for (const a of actions) expect(a, mode).toMatchObject({ mode: 'shadow', outcome: 'would_have', fallback });
      expect(decision).toBe('submit');
    }
  });
  it('an unknown mode is shadow', async () => {
    for (const mode of ['enforce', null, 'constructor']) expect((await run(make({ mode }))).actions[0]).toMatchObject({ mode: 'shadow', outcome: 'would_have', fallback: 'unknown_mode' });
  });
  it('one registry and one kill-switch reading per decision: a change half-way does not mix modes', async () => {
    const reg = registry('block');
    const getRegistry = vi.fn(() => reg);
    let reads = 0;
    const t = make({ getRegistry, controls: { isKillSwitchOn: () => reads++ > 0 } });
    expect(byPolicy((await run(t)).actions)).toEqual({ [P.REFUSE]: 'executed', [P.REVIEW]: 'executed', [P.RESTRICT]: 'review_queued' });
    expect(getRegistry).toHaveBeenCalledTimes(1);
    expect(reads).toBe(1);
  });
});

describe('first decision wins', () => {
  it('a redelivery writes and audits nothing and returns the stored decision, whatever the mode is now', async () => {
    const db = fakeQueryDb();
    const first = await run(make({ mode: 'block', db }));
    const before = JSON.stringify([...db.tables.get('kya_actions')]);
    for (const mode of ['shadow', 'draft', 'retired']) {
      const again = make({ mode, db });
      expect(await run(again), mode).toEqual(first);
      expect(JSON.stringify([...db.tables.get('kya_actions')])).toBe(before);
      expect(again.audit.record).not.toHaveBeenCalled();
      expect(again.ex.status()).toMatchObject({ deduped: 3, decided: 0, policyOff: 0, rollupPending: 0 });
    }
    const shadowFirst = fakeQueryDb();
    await run(make({ mode: 'shadow', db: shadowFirst }));
    expect((await run(make({ mode: 'block', db: shadowFirst }))).decision).toBe('submit');
  });
  it('concurrent deliveries write one row per policy', async () => {
    const t = make({ mode: 'flag', db: fakeQueryDb({ slow: true }) });
    await Promise.all(Array.from({ length: 5 }, () => run(t)));
    expect(t.rows()).toHaveLength(3);
    expect(t.audit.record).toHaveBeenCalledTimes(3);
    expect(t.ex.status().queueDepth).toBe(0);
  });
  it('one restriction recommendation per operator and UTC day; the row names the operator, not the day', async () => {
    const t = make({ mode: 'block' });
    const at = (n, ts) => ({ ...INVALID, verificationId: `KVR-${n}`, checkoutId: `CHK-${n}`, ts });
    await run(t, at('A', '2026-12-24T00:00:00.000Z'));
    await run(t, at('B', '2026-12-24T23:59:59.999Z'));
    await run(t, at('C', '2026-12-25T00:00:00.000Z'));
    const rows = t.rows().filter(r => r.policyId === P.RESTRICT);
    expect(rows.map(r => r.checkoutId).sort()).toEqual(['CHK-A', 'CHK-C']);
    for (const r of rows) expect(r).toMatchObject({ subjectKind: 'operator', subjectId: OPERATOR, outcome: 'review_queued' });
    expect(rows.map(r => r.actionId)).toContain(actionIdFor(`${OPERATOR}:2026-12-24`, P.RESTRICT));
  });
});

describe('a failure never throws and asks for a retry', () => {
  it('a failed write returns only its code; the retry completes the rest', async () => {
    const db = fakeQueryDb();
    const insert = db.insert.bind(db);
    let n = 0;
    db.insert = async (...a) => { if (++n === 2) throw Object.assign(new Error(`row of ${IDENTITY.agentId}`), { code: '57014' }); return insert(...a); };
    const t = make({ mode: 'block', db });
    expect(await run(t)).toEqual({ failed: '57014' });
    expect(t.rows()).toHaveLength(1);
    expect(t.ex.status()).toMatchObject({ failed: 1, lastFailureCode: '57014' });
    expect(t.logs.join()).not.toContain('SECRET');
    expect(await run(t)).toMatchObject({ decision: 'refuse', actions: [{}, {}, {}] });
    expect(t.rows()).toHaveLength(3);
    expect(t.audit.record).toHaveBeenCalledTimes(3);
  });
  it('unusable input is a failure, not a decision', async () => {
    const t = make({ mode: 'block' });
    const [refusal, , restrict] = pick(INVALID, 5);
    for (const args of [undefined, {}, { verification: INVALID }, { verification: null, picked: [] }, { verification: INVALID, picked: [{ ...refusal, policyId: 'TS-PAY-DECLINE' }] },
      { verification: { ...INVALID, ts: 'today' }, picked: [restrict] }, { verification: INVALID, picked: [{ ...refusal, subjectId: null }] }]) expect(await t.ex.decide(args)).toEqual({ failed: expect.any(String) });
    expect(t.rows()).toEqual([]);
  });
  it('a hung database fails with decide_timeout, frees the queue, and the abandoned run writes nothing more', async () => {
    const db = fakeQueryDb();
    const insert = db.insert.bind(db);
    let release;
    db.insert = (...a) => new Promise((resolve) => { release = () => resolve(insert(...a)); });
    const t = make({ mode: 'flag', db, timeoutMs: 20 });
    expect(await run(t)).toEqual({ failed: 'decide_timeout' });
    db.insert = insert;
    expect(await run(t, UNVERIFIED)).toMatchObject({ decision: 'submit' });
    release();
    await new Promise(r => setTimeout(r, 10));
    expect(t.rows().map(r => r.policyId).sort()).toEqual([P.REFUSE, P.STEPUP]);   // the write already in flight landed; the next ones never started
    expect(t.audit.record.mock.calls.map(([e]) => e.summary.policyId).sort()).toEqual([P.REFUSE, P.STEPUP]);   // and a stored row is audited
  });
  it('a write that outlives its timeout is never overtaken: the retry waits for it and answers from its row', async () => {
    const db = fakeQueryDb();
    const insert = db.insert.bind(db);
    let land;
    db.insert = (...a) => new Promise((resolve) => { land = () => resolve(insert(...a)); });
    let mode = 'block';
    const t = make({ db, timeoutMs: 20, getRegistry: () => registry(mode) });
    const refusal = { verification: INVALID, picked: pick(INVALID).slice(0, 1) };
    expect(await t.ex.decide(refusal)).toEqual({ failed: 'decide_timeout' });
    db.insert = insert;
    mode = 'shadow';
    expect(await t.ex.decide(refusal)).toEqual({ failed: 'action_write_pending' });
    expect(t.rows()).toEqual([]);
    land();
    await new Promise(r => setTimeout(r, 5));
    for (let i = 0; i < 2; i++) expect(await t.ex.decide(refusal)).toMatchObject({ decision: 'refuse', actions: [{ mode: 'block', outcome: 'executed' }] });
    expect(t.rows()).toMatchObject([{ mode: 'block', outcome: 'executed' }]);
    expect(t.audit.record.mock.calls.map(([e]) => [e.type, e.summary.mode])).toEqual([['kya.action_executed', 'block']]);
    expect(t.ex.status()).toMatchObject({ decided: 1, wouldHave: 0, rollupPending: 0 });
  });
  it('a late write that fails frees its id: the retry decides anew', async () => {
    const db = fakeQueryDb();
    const insert = db.insert.bind(db);
    let fail;
    db.insert = () => new Promise((_, reject) => { fail = () => reject(new Error('x')); });
    const t = make({ mode: 'block', db, timeoutMs: 20 });
    expect(await run(t, UNVERIFIED)).toEqual({ failed: 'decide_timeout' });
    db.insert = insert;
    fail();
    await new Promise(r => setTimeout(r, 5));
    expect(await run(t, UNVERIFIED)).toMatchObject({ decision: 'confirm' });
  });
  it('a logger that throws does not make decide throw', async () => {
    const t = make({ log: () => { throw new Error('x'); } });
    expect(await t.ex.decide(null)).toEqual({ failed: 'decide_input_invalid' });
  });
  it('an audit that throws, rejects or is missing changes nothing but a counter', async () => {
    for (const record of [() => { throw new Error('x'); }, async () => { throw new Error('x'); }]) {
      const t = make({ mode: 'block', getAudit: () => ({ record }) });
      expect((await run(t)).decision).toBe('refuse');
      await new Promise(r => setImmediate(r));
      expect(t.ex.status().auditFailed).toBe(3);
    }
    const t = make({ mode: 'block', getAudit: () => { throw new Error('x'); } });
    expect((await run(t)).decision).toBe('refuse');
    expect((await run(make({ mode: 'block', getAudit: () => null }))).decision).toBe('refuse');
  });
});

describe('what is recorded', () => {
  it('a row has exactly the fields of kya_actions; no agent, key, mandate, principal, counterparty or amount anywhere', async () => {
    for (const mode of ['shadow', 'flag', 'escalate', 'block']) {
      const t = make({ mode });
      const { actions } = await run(t);
      t.ex.flushRollup();
      expect(actions[0]).toEqual({
        actionId: actionIdFor(INVALID.checkoutId, P.REFUSE), verificationId: INVALID.verificationId, checkoutId: INVALID.checkoutId, subjectKind: 'checkout', subjectId: INVALID.checkoutId,
        policyId: P.REFUSE, policyVersion: 2, mode, fallback: null, action: 'refuse_checkout', outcome: expect.any(String), reasonCodes: ['replay'], ts: INVALID.ts, createdAt: new Date(NOW).toISOString(), runId: INVALID.runId, simulated: true
      });
      const text = JSON.stringify([t.rows(), t.audit.record.mock.calls, t.logs]);
      for (const value of Object.values(IDENTITY)) expect(text, mode).not.toContain(String(value));
    }
  });
  it('audits flagged, queued and executed actions one by one; the audit log keeps the whole summary', async () => {
    for (const [mode, type] of [['flag', 'kya.action_flagged'], ['escalate', 'kya.review_queued'], ['block', 'kya.action_executed']]) {
      const t = make({ mode });
      const { actions: [refusal] } = await run(t);
      const [event] = t.audit.record.mock.calls[0];
      expect(event).toEqual({ type, actor: 'kya-verification', subject: { kind: 'checkout', id: INVALID.checkoutId },
        summary: { policyId: P.REFUSE, policyVersion: 2, mode, action: 'refuse_checkout', outcome: refusal.outcome, reasonCodes: ['replay'] }, refs: [refusal.actionId, INVALID.verificationId] });
      expect(sanitizeAuditEvent(event)).toEqual(event);
    }
  });
  it('would-have actions are audited as counts: at 200, after 5 minutes, or on flush', async () => {
    let now = NOW;
    const t = make({ mode: 'shadow', clock: () => now });
    const one = (n) => t.ex.decide({ verification: UNVERIFIED, picked: [{ ...pick(UNVERIFIED)[0], subjectId: `CHK-${n}` }] });
    for (let i = 1; i < ROLLUP_MAX; i++) await one(i);
    expect(t.audit.record).not.toHaveBeenCalled();
    await one(ROLLUP_MAX);
    expect(t.audit.record).toHaveBeenCalledTimes(1);
    const [event] = t.audit.record.mock.calls[0];
    expect(event).toMatchObject({ type: 'kya.would_have_rollup', subject: { kind: 'policy_pack', id: 'kya' }, summary: { total: 200, refuse: 0, stepUp: 200, review: 0, restrict: 0 }, refs: [] });
    expect(sanitizeAuditEvent(event)).toEqual(event);
    await one('x'); now += ROLLUP_EVERY_MS; await one('y');
    expect(t.audit.record.mock.calls[1][0].summary.total).toBe(2);
    await one('z');
    expect(t.ex.status().rollupPending).toBe(1);
    t.ex.flushRollup(); t.ex.flushRollup();
    expect(t.audit.record).toHaveBeenCalledTimes(3);
  });
});

describe('a restriction is a recommendation', () => {
  it('the executor writes kya_actions only and holds no way to change an operator', async () => {
    const db = fakeQueryDb();
    const t = make({ mode: 'block', db });
    await run(t);
    expect([...db.tables.keys()]).toEqual(['kya_actions']);
    expect(t.ex).not.toHaveProperty('stores');
    expect(readFileSync(new URL('../executor.js', import.meta.url), 'utf8')).not.toMatch(/from '\.\/(registry|approvals|services|runtime)\.js'/);
  });
});
