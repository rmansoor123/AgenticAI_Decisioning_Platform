// backend/services/kya/__tests__/liability-sweep.test.js — plan K4 Task 4, ruling U8: what the sweep may touch, and that one bad case
// stops nothing else. The kept and earlier runs stay exactly as they were made.
import { describe, it, expect, afterEach, vi } from 'vitest';
const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
const { liabilityWorld, OUTSIDE, ANA } = await import('./helpers/liability-world.js');
const { FIRST_SWEEP_MS, SWEEP_EVERY_MS } = await import('../liability/service.js');

const [KEPT, NEW] = ['KSIM-3030_20261221T1300', 'KSIM-41_20261224T1201'];
const world = (over) => liabilityWorld({ dbRef, ...over });
afterEach(() => { vi.useRealTimers(); });

describe('kept and earlier runs (U8)', () => {
  it('a run KYA knew at the start gets no case, neither for its old disputes nor for one that comes later; live and new runs do', async () => {
    const w = world({ runs: [KEPT] });
    const old = w.dispute(1, { runId: KEPT }); const live = w.dispute(2);
    await w.svc.sweep();
    const late = w.dispute(3, { runId: KEPT }); const fresh = w.dispute(4, { runId: NEW }); w.runs.push(NEW);
    await w.svc.sweep();
    expect([await w.row(old), await w.row(late)]).toEqual([null, null]);
    expect([(await w.row(live)).status, (await w.row(fresh)).runId]).toEqual(['proposed', NEW]);
  });
  it('a run is known by its disputes or its cases too, when the request log has none of it', async () => {
    const w = world();
    const old = w.dispute(1, { runId: KEPT });
    await w.svc.sweep();
    expect(await w.row(old)).toBeNull();
    const before = world({ db: w.db }); const d = before.dispute(2, { runId: NEW });
    await before.svc.propose(d);
    const restarted = world({ db: w.db }); restarted.facts[d.disputeId] = { ...OUTSIDE, codes: ['mandate_expired'] };
    const writes = restarted.writes();
    await restarted.svc.noteEarlierRuns();
    restarted.disputes.push(d);
    await restarted.svc.sweep();
    expect(restarted.writes()).toBe(writes);
  });
  it('the cases of an earlier run are not followed, finished or flagged by the sweep, whatever happened to their disputes', async () => {
    const w = world(); await w.operator(); await w.deposit();
    const [open, confirmed, recovered] = [1, 2, 3].map(n => w.dispute(n, { runId: KEPT }));
    for (const d of w.disputes) await w.svc.propose(d);
    await w.confirm(confirmed); await w.confirm(recovered); await w.recover(recovered);
    w.svc = w.build();   // the gateway starts again
    for (const d of [open, confirmed, recovered]) { w.facts[d.disputeId] = { ...OUTSIDE, hijackSignal: true, codes: [] }; d.state = 'won'; }
    const before = JSON.stringify([...w.db.tables]);
    w.svc.start(); await w.svc.sweep(); await w.svc.sweep(); await w.svc.stop();
    expect(JSON.stringify([...w.db.tables])).toBe(before);
    expect(w.svc.status()).toMatchObject({ proposed: 0, refreshed: 0, attention: 0, sweepFailed: 0 });
  });
  it('while it is not known which runs are earlier, only live cases are worked on; no request log at all is the same', async () => {
    let broken = true;
    const w = world({ requests: { runIdsSince: async () => { if (broken) throw Object.assign(new Error('SECRET'), { code: 'kya_store_timeout' }); return [KEPT]; } } });
    const [live, old] = [w.dispute(1), w.dispute(2, { runId: KEPT })];
    await w.svc.sweep(); await w.svc.sweep();
    expect([(await w.row(live)).status, await w.row(old)]).toEqual(['proposed', null]);
    expect(w.svc.status()).toMatchObject({ sweepFailed: 2, lastFailureCode: 'kya_store_timeout', sweeps: 2 });
    expect(w.logs).toEqual(['[kya] liability sweep failed: code=kya_store_timeout']);
    broken = false; await w.svc.sweep();
    expect(await w.row(old)).toBeNull();
    const fresh = w.dispute(3, { runId: NEW }); await w.svc.sweep();
    expect((await w.row(fresh)).status).toBe('proposed');
    const none = world({ requests: null }); const [a, b] = [none.dispute(1), none.dispute(2, { runId: NEW })];
    await none.svc.sweep();
    expect([(await none.row(a)).status, await none.row(b)]).toEqual(['proposed', null]);
  });
  it('a person can still act on a case of an earlier run', async () => {
    const w = world(); await w.operator(); const d = w.dispute(1, { runId: KEPT });
    await w.svc.propose(d); w.svc = w.build(); await w.svc.sweep();
    expect((await w.confirm(d, ANA)).status).toBe('confirmed');
  });
});

describe('the sweep', () => {
  it('300 disputes: one case each, and a second sweep writes nothing', async () => {
    const w = world(); for (let i = 0; i < 300; i++) w.dispute(i);
    await w.svc.sweep(); const writes = w.writes();
    expect([w.rows('kya_liability').length, writes]).toEqual([300, 300]);
    await w.svc.sweep();
    expect(w.writes()).toBe(writes);
  });
  it('a dispute that cannot be read stops no other, and is logged once by its code until a sweep is clean', async () => {
    const w = world(); const [a, bad, b] = [1, 2, 3].map(n => w.dispute(n));
    w.facts[bad.disputeId] = Object.assign(new Error('BYR-SECRETPERSON'), { code: 'kya_store_timeout' });
    await w.svc.sweep(); await w.svc.sweep();
    expect([await w.row(a), await w.row(b)].map(r => r.status)).toEqual(['proposed', 'proposed']);
    expect([await w.row(bad), w.logs]).toEqual([null, ['[kya] liability sweep failed: code=kya_store_timeout']]);
    delete w.facts[bad.disputeId]; await w.svc.sweep();
    expect((await w.row(bad)).status).toBe('proposed');
  });
  it('a failing list of disputes does not stop the cases already there', async () => {
    let broken = false; const all = [];
    const w = world({ reader: { listAgentDisputes: async () => { if (broken) throw new Error('down'); return all; } } }); await w.operator(); await w.deposit();
    const d = w.dispute(1); await w.svc.propose(d); await w.confirm(d); await w.recover(d);
    broken = true; d.state = 'won'; await w.svc.sweep();
    expect((await w.row(d)).attention).toBe('recovery_basis_gone');
  });
  it('a dispute that is gone: its proposal stays, a recovery is flagged once, and nothing is posted', async () => {
    const w = world(); await w.operator(); await w.deposit();
    const [a, b] = [w.dispute(1), w.dispute(2)]; await w.svc.sweep(); await w.confirm(b); await w.recover(b);
    w.disputes.length = 0; const ledger = w.rows('financial_ledger').length;
    await w.svc.sweep(); await w.svc.sweep();
    expect([(await w.row(a)).status, (await w.row(b)).attentionCodes, w.rows('financial_ledger').length]).toEqual(['proposed', ['recovery_basis_gone'], ledger]);
  });
  it('a case that is deleted while the sweep is at work is skipped: no failed sweep, no log line, nothing written back', async () => {
    const w = world(); await w.operator(); await w.deposit(); const { liability } = w.stores;
    const down = { ...w.db, insert: async (t, ...a) => { if (t === 'financial_ledger') throw new Error('down'); return w.db.insert(t, ...a); }, update: async (t, pk, id, r) => { const changes = w.db.tables.get(t)?.has(id) ? 1 : 0; await w.db.update(t, pk, id, r); return { changes }; } };
    const [a, b, c] = [1, 2, 3].map(n => w.dispute(n)); await w.svc.sweep();
    await w.confirm(a); dbRef.current = down; await expect(w.recover(a)).rejects.toThrow('down'); dbRef.current = { ...down, insert: w.db.insert };
    await w.svc.reopen({ ...(await w.at(a)), reasonCode: 'new_evidence', reviewer: ANA });
    for (const reviewer of [ANA, { reviewerId: 'ben' }]) await w.confirm(a, reviewer);
    await w.recover(a, { reviewerId: 'caz' });   // its first recovery was given up, so the sweep reads this case twice
    await w.confirm(b); w.facts[b.disputeId] = { ...OUTSIDE, codes: ['mandate_expired'] };   // to be flagged
    w.facts[c.disputeId] = { ...OUTSIDE, codes: ['mandate_expired'] };   // to be refreshed
    const ids = await Promise.all([a, b, c].map(async d => (await w.row(d)).liabilityId)); const gone = (id) => liability.delete(id);
    const settle = w.svc._settle.bind(w.svc); w.svc._settle = async (row) => { await settle(row); if (row.liabilityId === ids[0]) await gone(ids[0]); };
    const read = w.svc.evidence.forLiability; w.svc.evidence = { forLiability: async (d) => { const found = await read(d); if (d !== a) await gone(ids[[a, b, c].indexOf(d)]); return found; } };
    w.disputes.splice(0, 2); w.svc.disputes.get = async (id) => [a, b, c].find(d => d.disputeId === id) ?? null;   // a and b are no longer listed: only the sweep over the cases meets them
    await w.svc.sweep();
    expect(w.svc.status()).toMatchObject({ sweepFailed: 0, lastFailureCode: null }); expect(w.logs).toEqual([]); expect(w.rows('kya_liability')).toEqual([]);
  });
  it('the request of a run\'s dispute is gone: its cleanup is under way, and no case is made', async () => {
    const w = world(); await w.svc.noteEarlierRuns(); const [run, live] = [w.dispute(1, { runId: NEW }), w.dispute(2)];
    for (const d of [run, live]) w.facts[d.disputeId] = { ...OUTSIDE, missing: 'request' };
    await w.svc.sweep();
    expect([await w.row(run), (await w.row(live)).status]).toEqual([null, 'proposed']);
  });
  it('two at once are one; a stop waits for the case in progress and begins no other', async () => {
    const w = world(); for (let i = 0; i < 50; i++) w.dispute(i);
    let open; const gate = new Promise(r => { open = r; }); let asked = 0; const read = w.svc.evidence.forLiability;
    w.svc.evidence = { forLiability: async (d) => { asked++; await gate; return read(d); } };
    const first = w.svc.sweep(); expect(w.svc.sweep()).toBe(first);
    await vi.waitFor(() => expect(asked).toBe(1));
    let done = false; const stopped = w.svc.stop().then(() => { done = true; });
    await new Promise(r => setTimeout(r, 5)); expect(done).toBe(false);
    open(); await stopped;
    expect([asked, w.rows('kya_liability').length]).toEqual([1, 1]);
  });
  it('the timer: the earlier runs are read at once, the first sweep after half a minute, then every minute; a stop ends it', async () => {
    vi.useFakeTimers();
    const asked = vi.fn(async () => []); const w = world({ requests: { runIdsSince: asked } });
    w.svc.start(); w.svc.start();
    expect(asked).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS - 1); expect(w.svc.stats.sweeps).toBe(0);
    await vi.advanceTimersByTimeAsync(1); expect(w.svc.stats.sweeps).toBe(1);
    await vi.advanceTimersByTimeAsync(SWEEP_EVERY_MS); expect(w.svc.stats.sweeps).toBe(2);
    await w.svc.stop(); w.svc.start();
    await vi.advanceTimersByTimeAsync(5 * SWEEP_EVERY_MS); expect(w.svc.stats.sweeps).toBe(2);
    expect(asked).toHaveBeenCalledTimes(1);
  });
});

describe('the risk event of a confirmed case', () => {
  it('one row, with the party and the rule only; none before the confirmation, another after a second decision', async () => {
    const w = world(); const d = w.dispute(1); await w.svc.sweep();
    expect(w.rows('risk_events')).toEqual([]);
    await w.confirm(d);
    const [event] = w.rows('risk_events'); const { liabilityId } = await w.row(d);
    expect(event).toMatchObject({ domain: 'kya', eventType: 'LIABILITY_ASSIGNED', riskScore: null, runId: null, simulated: true });
    expect(event.metadata).toEqual({ liabilityId, party: 'operator', rule: (await w.row(d)).proposal.rule, rulesVersion: (await w.row(d)).proposal.version });
    expect(JSON.stringify(event)).not.toMatch(/PDS-|CHK-|KOP-|BYR-|SLR-/);
    expect(await w.svc.riskEvents.liabilityAssigned(await w.row(d))).toBe('exists');
    expect(w.rows('risk_events')).toHaveLength(1);
  });
  it('the event cannot be written: the confirmation stands and the failure is counted', async () => {
    const w = world(); const d = w.dispute(1); await w.svc.sweep();
    const { insert } = w.db; dbRef.current = { ...w.db, insert: async (t, ...a) => { if (t === 'risk_events') throw new Error('down'); return insert(t, ...a); } };
    expect((await w.confirm(d)).status).toBe('confirmed');
    expect(w.svc.status().riskEventsFailed).toBe(1);
  });
});
