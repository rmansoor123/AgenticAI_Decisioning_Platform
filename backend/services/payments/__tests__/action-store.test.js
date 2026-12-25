// Plan P2 rulings 6, 8, 20: pay_actions / pay_holds stores. Digit-free ids, time-bounded limited reads, holds by event time.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { ActionStore, HoldStore, actionIdFor, holdIdFor } from '../action-store.js';

describe('payments action and hold stores', () => {
  it('ids are deterministic, digit-free and per (policy, checkout) / (kind, target, action)', () => {
    const a = actionIdFor('TS-PAY-3DS', 'CHK-ABCDEFGH-000001');
    expect(a).toMatch(/^PAC-[a-p]{20}$/);
    expect(actionIdFor('TS-PAY-3DS', 'CHK-ABCDEFGH-000001')).toBe(a);
    expect(actionIdFor('TS-PAY-REVIEW', 'CHK-ABCDEFGH-000001')).not.toBe(a);
    expect(holdIdFor('device', 'dvk_' + 'a'.repeat(32), a)).toMatch(/^PHD-[a-p]{20}$/);
  });
  it('listByCheckout is exhaustive and indexed; listWindow bounds ts in the WHERE clause and keeps the newest', async () => {
    const db = fakeQueryDb();
    const s = new ActionStore({ getDb: () => db });
    for (let i = 0; i < 5; i++) await s.put({ actionId: `PAC-${'abcde'[i].repeat(20)}`, checkoutId: i < 3 ? 'CHK-A' : 'CHK-B', ts: `2026-12-10T12:0${i}:00.000Z` });
    expect((await s.listByCheckout('CHK-A')).map(r => r.actionId).sort()).toHaveLength(3);
    const w = await s.listWindow({ sinceIso: '2026-12-10T12:01:00.000Z', limit: 2 });
    expect(w.actions.map(r => r.ts)).toEqual(['2026-12-10T12:04:00.000Z', '2026-12-10T12:03:00.000Z']);
    expect(w.truncated).toBe(true);
    expect(db.calls.filter(c => c.op === 'query' && c.table === 'pay_actions').every(c => /data->>'(checkoutId|ts)'/.test(c.where))).toBe(true);
  });
  it('a hold is placed once, expires by event time, and activeFor is bounded by expiresAt and filtered by kind and class', async () => {
    const db = fakeQueryDb();
    const h = new HoldStore({ getDb: () => db });
    const base = { kind: 'device', targetRef: 'dvk_' + 'b'.repeat(32), outcome: 'would_have', ttlMinutes: 60, smallAmountOnly: false, heldAt: '2026-12-10T12:00:00.000Z', actionId: 'PAC-' + 'c'.repeat(20), policyId: 'TS-PAY-VELOCITY-HOLD', checkoutId: 'CHK-H', actionsVersion: 'pay-actions-v1', runId: 'PSIM-H', simulated: true };
    const first = await h.place(base);
    expect(first.created).toBe(true);
    expect(first.hold.expiresAt).toBe('2026-12-10T13:00:00.000Z');
    expect((await h.place(base)).created).toBe(false);
    const at = (ts, extra = {}) => h.activeFor({ kind: 'device', targetRef: base.targetRef, ts, outcome: 'would_have', ...extra });
    expect(await at('2026-12-10T12:30:00.000Z')).toHaveLength(1);
    expect(await at('2026-12-10T13:00:00.000Z')).toHaveLength(0);
    expect(await at('2026-12-10T11:59:00.000Z')).toHaveLength(0);
    expect(await at('2026-12-10T12:30:00.000Z', { outcome: 'executed' })).toHaveLength(0);
    expect(await at('2026-12-10T12:30:00.000Z', { kind: 'card' })).toHaveLength(0);
    expect(await h.activeFor({ kind: 'device', targetRef: null, ts: '2026-12-10T12:30:00.000Z', outcome: 'would_have' })).toEqual([]);
    const q = db.calls.filter(c => c.op === 'query' && c.table === 'pay_holds');
    expect(q.every(c => c.where === "data->>'targetRef' = ? AND data->>'expiresAt' >= ?" && c.limit <= 21)).toBe(true);
  });
  it('fail safe: a non-canonical heldAt or a ttl outside 1..7 days places no hold (never a mis-boxed one)', async () => {
    const db = fakeQueryDb();
    const h = new HoldStore({ getDb: () => db });
    const base = { kind: 'card', targetRef: 'cfp_' + 'b'.repeat(32), outcome: 'executed', ttlMinutes: 60, heldAt: '2026-12-10T12:00:00.000Z', actionId: 'PAC-' + 'd'.repeat(20), policyId: 'TS-PAY-VELOCITY-HOLD', checkoutId: 'CHK-H', actionsVersion: 'pay-actions-v1', runId: 'PSIM-H', simulated: true };
    for (const over of [{ heldAt: '10 Dec 2026 12:00' }, { heldAt: null }, { heldAt: '2026-12-10 12:00:00' }, { heldAt: '2026-02-31T12:00:00.000Z' }, { ttlMinutes: 0 }, { ttlMinutes: 10081 }, { ttlMinutes: 1.5 }, { ttlMinutes: '60' }]) {
      expect(await h.place({ ...base, ...over })).toEqual({ hold: null, created: false, invalid: true });
    }
    expect(db.calls.some(c => c.op === 'insert')).toBe(false);
  });
  it('a hold placed at a canonical-grammar ts without milliseconds is stored canonical and compared as instants', async () => {
    const db = fakeQueryDb();
    const h = new HoldStore({ getDb: () => db });
    const ref = 'dvk_' + 'e'.repeat(32);
    const { hold } = await h.place({ kind: 'device', targetRef: ref, outcome: 'would_have', ttlMinutes: 1, heldAt: '2026-12-10T12:00:00Z', actionId: 'PAC-' + 'f'.repeat(20), policyId: 'TS-PAY-VELOCITY-HOLD', checkoutId: 'CHK-H', actionsVersion: 'pay-actions-v1', runId: null, simulated: false });
    expect(hold).toMatchObject({ heldAt: '2026-12-10T12:00:00.000Z', expiresAt: '2026-12-10T12:01:00.000Z' });
    // '12:00:59Z' sorts after '12:00:59.500Z' as text; as instants it is inside the window.
    expect(await h.activeFor({ kind: 'device', targetRef: ref, ts: '2026-12-10T12:00:59Z', outcome: 'would_have' })).toHaveLength(1);
    expect(await h.activeFor({ kind: 'device', targetRef: ref, ts: '2026-12-10T12:01:00Z', outcome: 'would_have' })).toHaveLength(0);
    expect(await h.activeFor({ kind: 'device', targetRef: ref, ts: 'yesterday', outcome: 'would_have' })).toEqual([]);
    expect(await h.activeFor({ kind: 'device', targetRef: ref, ts: '2026-12-09T36:00:00.000Z', outcome: 'would_have' })).toEqual([]);
    const q = db.calls.filter(c => c.op === 'query' && c.table === 'pay_holds');
    expect(q.length).toBe(2);
    expect(q.map(c => c.params[1])).toEqual(['2026-12-10T12:00:59.000Z', '2026-12-10T12:01:00.000Z']);
  });
  it('listByRun is exhaustive for both stores; HoldStore.listWindow bounds heldAt', async () => {
    const db = fakeQueryDb();
    const a = new ActionStore({ getDb: () => db });
    const h = new HoldStore({ getDb: () => db });
    for (let i = 0; i < 3; i++) await a.put({ actionId: `PAC-${'ghi'[i].repeat(20)}`, checkoutId: 'CHK-R', ts: `2026-12-10T12:0${i}:00.000Z`, runId: i < 2 ? 'PSIM-R' : 'PSIM-S' });
    expect((await a.listByRun('PSIM-R')).length).toBe(2);
    for (let i = 0; i < 3; i++) await h.place({ kind: 'device', targetRef: `dvk_${'jkl'[i].repeat(32)}`, outcome: 'would_have', ttlMinutes: 60, heldAt: `2026-12-10T12:0${i}:00.000Z`, actionId: 'PAC-' + 'm'.repeat(20), policyId: 'TS-PAY-VELOCITY-HOLD', checkoutId: 'CHK-R', actionsVersion: 'pay-actions-v1', runId: 'PSIM-R', simulated: true });
    expect((await h.listByRun('PSIM-R')).length).toBe(3);
    const w = await h.listWindow({ sinceIso: '2026-12-10T12:01:00.000Z', limit: 5 });
    expect(w).toMatchObject({ truncated: false });
    expect(w.holds.map(x => x.heldAt)).toEqual(['2026-12-10T12:02:00.000Z', '2026-12-10T12:01:00.000Z']);
    expect(db.calls.filter(c => c.op === 'query' && c.table === 'pay_holds').every(c => /data->>'(runId|heldAt)'/.test(c.where))).toBe(true);
  });
});

describe('single definitions and run scope (Task 4 fix round 1)', () => {
  it('the store uses the core canonicalInstant (no local copy, no own TS_RE)', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('../action-store.js', import.meta.url), 'utf8');
    expect(src).toMatch(/import \{[^}]*canonicalInstant[^}]*\} from '..\/..\/agents\/core\/payment-risk\/actions\.js'/);
    expect(src).not.toMatch(/function canonicalInstant|TS_RE/);
    const ex = readFileSync(new URL('../executor.js', import.meta.url), 'utf8');
    expect(ex).not.toMatch(/function canonicalInstant|TS_RE|toISOString\(\)\.slice/);
  });
  it('activeFor with a scope keeps only holds of that run (simulated) or live holds (not simulated)', async () => {
    const db = fakeQueryDb();
    const h = new HoldStore({ getDb: () => db });
    const ref = 'dvk_' + 'n'.repeat(32);
    const base = { kind: 'device', targetRef: ref, outcome: 'would_have', ttlMinutes: 60, heldAt: '2026-12-10T12:00:00.000Z', policyId: 'TS-PAY-VELOCITY-HOLD', checkoutId: 'CHK-S', actionsVersion: 'pay-actions-v1' };
    await h.place({ ...base, actionId: 'PAC-' + 'a'.repeat(20), runId: 'PSIM-A', simulated: true });
    await h.place({ ...base, actionId: 'PAC-' + 'b'.repeat(20), runId: null, simulated: false });
    const at = (scope) => h.activeFor({ kind: 'device', targetRef: ref, ts: '2026-12-10T12:30:00.000Z', outcome: 'would_have', scope });
    expect((await at({ runId: 'PSIM-A', simulated: true })).map(x => x.runId)).toEqual(['PSIM-A']);
    expect(await at({ runId: 'PSIM-B', simulated: true })).toEqual([]);
    expect((await at({ runId: null, simulated: false })).map(x => x.simulated)).toEqual([false]);
    expect(await at({ runId: 'PSIM-A', simulated: false })).toHaveLength(1);   // not simulated: live holds only, runId ignored
  });
});

describe('fix round 2 (N2): the run scope is in the hold query itself', () => {
  it('more than 21 newer holds of other runs (and of the other class) on one BIN hide nothing', async () => {
    const db = fakeQueryDb();
    const h = new HoldStore({ getDb: () => db });
    const base = { kind: 'bin', targetRef: '990001', ttlMinutes: 60, smallAmountOnly: true, heldAt: '2026-12-10T12:00:00.000Z', policyId: 'TS-PAY-VELOCITY-HOLD', checkoutId: 'CHK-S', actionsVersion: 'pay-actions-v1' };
    await h.place({ ...base, outcome: 'would_have', actionId: 'PAC-' + 'a'.repeat(20), runId: 'PSIM-OWN', simulated: true });
    await h.place({ ...base, outcome: 'would_have', actionId: 'PAC-' + 'b'.repeat(20), runId: null, simulated: false });
    const letters = 'cdefghijklmnop';
    for (let i = 0; i < 26; i++) await h.place({ ...base, outcome: i % 2 ? 'executed' : 'would_have', actionId: `PAC-${letters[i % 14].repeat(10)}${letters[Math.floor(i / 14)].repeat(10)}`, runId: `PSIM-OTHER${'abcdefghijklmnopqrstuvwxyz'[i]}`, simulated: true });
    expect(db.tables.get('pay_holds').size).toBe(28);
    const at = (scope) => h.activeFor({ kind: 'bin', targetRef: '990001', ts: '2026-12-10T12:30:00.000Z', outcome: 'would_have', scope });
    expect((await at({ runId: 'PSIM-OWN', simulated: true })).map(x => x.actionId)).toEqual(['PAC-' + 'a'.repeat(20)]);
    expect((await at({ runId: null, simulated: false })).map(x => x.actionId)).toEqual(['PAC-' + 'b'.repeat(20)]);
    const scoped = db.calls.filter(c => c.op === 'query' && c.table === 'pay_holds').slice(-2);
    expect(scoped.map(c => c.where)).toEqual([
      "data->>'targetRef' = ? AND data->>'expiresAt' >= ? AND data->>'kind' = ? AND data->>'outcome' = ? AND data->>'simulated' = ? AND data->>'runId' = ?",
      "data->>'targetRef' = ? AND data->>'expiresAt' >= ? AND data->>'kind' = ? AND data->>'outcome' = ? AND data->>'simulated' = ?"
    ]);
    expect(scoped.every(c => c.limit <= 21)).toBe(true);
  });
});
