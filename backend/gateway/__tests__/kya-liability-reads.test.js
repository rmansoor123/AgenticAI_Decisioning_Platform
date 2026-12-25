// backend/gateway/__tests__/kya-liability-reads.test.js — plan K4, final review I2: how many reads a page of the liability list costs, with
// Payments' real reader. The list reads the disputes of its own page only, and answers what it answered when it read them all.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { createAgentDisputeReader } from '../../services/payments/disputes/agent-dispute-view.js';
import { liabilityWorld, NOW } from '../../services/kya/__tests__/helpers/liability-world.js';
import { listCases, summarise } from '../../services/kya/liability/views.js';

const DISPUTES = 1000;
let w; let open; let most;
const reads = async (work) => { w.db.calls.length = 0; const result = await work(); return { result, count: w.db.calls.length, tables: Object.groupBy(w.db.calls, c => c.table) }; };

beforeAll(async () => {
  const real = createAgentDisputeReader({ getDb: () => dbRef.current }); open = 0; most = 0;
  const get = async (id) => { most = Math.max(most, ++open); try { return await real.get(id); } finally { open--; } };
  w = liabilityWorld({ dbRef, reader: { get, listAgentDisputes: real.listAgentDisputes } });
  for (let i = 0; i < DISPUTES; i++) {
    const [disputeId, checkoutId, lossId] = [`PDS-${String(i).padStart(20, 'a')}`, `CHK-${i}`, `PLS-${i}`]; const state = ['lost', 'won', 'submitted'][i % 3];
    await w.db.insert('pay_checkouts', 'checkout_id', checkoutId, { checkoutId, agentRequestRef: `KRQ-${i}`, amount: 49.99, currency: 'USD', simulated: true });
    await w.db.insert('pay_disputes', 'dispute_id', disputeId, { disputeId, checkoutId, agentPurchase: i % 50 !== 7, reasonCategory: 'fraud', state, followUpsDone: state !== 'submitted', amountCents: 1000 + i, simulated: true });
    if (state === 'lost') await w.db.insert('pay_losses', 'loss_id', lossId, { lossId, checkoutId, disputeId, amountCents: 1000 + i, posting: { status: 'posted' } });
    w.now = NOW + i * 1000; await w.svc.propose({ disputeId, checkoutId, simulated: true });
  }
}, 60000);
beforeEach(() => { most = 0; });

describe('with 1,000 disputes', () => {
  it('a page of 100 cases reads three rows per case and its own cases, never every dispute, and eight disputes at a time at most', async () => {
    const { result, tables } = await reads(() => listCases({ service: w.svc }));
    expect(result.cases).toHaveLength(100); expect(result.total).toBe(DISPUTES);
    expect(['pay_disputes', 'pay_checkouts', 'pay_losses'].map(t => tables[t].length)).toEqual([100, 98, 98]);   // two of them are not about an agent purchase
    expect(tables.pay_disputes.every(c => c.op === 'getById')).toBe(true); expect(most).toBe(8);
  });
  it('every page says of each dispute what the list of all disputes says', async () => {
    const all = new Map((await w.svc.disputes.listAgentDisputes()).map(d => [d.disputeId, { state: d.state, settled: d.settled, amountCents: d.amountCents, currency: d.currency }]));
    let after = null; let seen = 0;
    do {
      const { cases, nextCursor, disputesRead } = await listCases({ service: w.svc, after, limit: 70 }); expect(disputesRead).toBe(true);
      expect(cases.map(c => c.dispute)).toEqual(cases.map(c => all.get(c.disputeId) ?? null)); seen += cases.length; after = nextCursor && cases.at(-1);
    } while (after);
    expect([seen, all.size]).toEqual([DISPUTES, 980]);
  });
  it('an empty page reads no dispute; one that cannot be read leaves them all unread, and no more are asked for', async () => {
    expect((await reads(() => listCases({ service: w.svc, status: 'reversed' }))).tables.pay_disputes).toBeUndefined();
    const { get } = w.svc.disputes; let asked = 0; w.svc.disputes.get = async (id) => { if (++asked === 3) throw new Error('down'); return get(id); };
    const page = await listCases({ service: w.svc }); w.svc.disputes.get = get;
    expect([page.disputesRead, page.cases.length, page.cases.some(c => c.dispute), asked]).toEqual([false, 100, false, 8]);
  });
  it('the limit that CLAUDE.md states: the summary and an idle sweep read every dispute', async () => {
    const calls = async (work) => (await reads(work)).count;
    await w.svc.sweep();
    // the evidence is a stand-in here: with the real one a sweep makes up to five more reads for each open case
    expect([await calls(() => listCases({ service: w.svc })), await calls(() => summarise({ service: w.svc, nowMs: w.now })), await calls(() => w.svc.sweep())]).toEqual([301, 1966, 2946]);
  });
});
