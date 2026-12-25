// Plan K4 Task 3: the read-only view of disputes on agent purchases, the only thing the gateway hands out about them.
import { describe, it, expect, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createAgentDisputeReader } from '../disputes/agent-dispute-view.js';
import { seedCheckout } from './helpers/dispute-world.js';

const REF = 'KRQ-ABCDEFGHIJKLMNOP';
let db, reader;
const put = (n, over = {}) => db.insert('pay_disputes', 'dispute_id', `PDS-${n}`, {
  disputeId: `PDS-${n}`, checkoutId: 'CHK-TEST-000001', agentPurchase: true, reasonCategory: 'fraud', state: 'evidence_due', followUpsDone: true, attention: null, amountCents: 4000, runId: 'KSIM-1', simulated: true, ...over
});
const loss = (n, over = {}) => db.insert('pay_losses', 'loss_id', `PLS-${n}`, { lossId: `PLS-${n}`, checkoutId: 'CHK-TEST-000001', disputeId: 'PDS-a', amountCents: 4000, posting: { status: 'posted' }, ...over });
const stored = () => JSON.stringify([...db.tables].filter(([, r]) => r.size).map(([t, r]) => [t, [...r]]));   // the fake db creates an empty table on a read
beforeEach(async () => {
  db = fakeQueryDb();
  reader = createAgentDisputeReader({ getDb: () => db });
  await seedCheckout(db, { agentRequestRef: REF });
});

describe('agent dispute reader', () => {
  it('shows an open dispute with what was charged, the account only for comparison, and nothing of the card', async () => {
    await put('a');
    expect(await reader.get('PDS-a')).toEqual({
      disputeId: 'PDS-a', checkoutId: 'CHK-TEST-000001', requestRef: REF, reasonCategory: 'fraud', purchase: { amountCents: 4999, currency: 'USD', counterparty: 'SLR-TESTONE', accountId: 'BYR-ABCDEFGHIJ' },
      state: 'evidence_due', settled: true, attention: null, amountCents: 4000, currency: 'USD', loss: null, runId: 'KSIM-1', simulated: true
    });
  });
  it.each([
    ['won', { state: 'won' }, [], { state: 'won', settled: true, loss: null }],
    ['lost, follow-ups open', { state: 'lost', followUpsDone: false }, [], { state: 'lost', settled: false, loss: null }],
    ['lost, posted', { state: 'lost' }, [{}], { loss: { lossId: 'PLS-0', amountCents: 4000, posted: true } }],
    ['lost, not posted', { state: 'lost' }, [{ posting: { status: 'pending' } }], { loss: { lossId: 'PLS-0', amountCents: 4000, posted: false } }],
    ['two losses: nothing to rely on', { state: 'lost' }, [{}, {}], { loss: null }],
    ['the loss of another dispute or a refund', { state: 'lost' }, [{ disputeId: 'PDS-z' }, { disputeId: null }], { loss: null }],
    ['flagged', { attention: 'ledger_imbalanced' }, [], { attention: 'ledger_imbalanced' }]
  ])('%s', async (_, row, losses, expected) => {
    await put('a', row);
    for (const [i, l] of losses.entries()) await loss(i, l);
    expect(await reader.get('PDS-a')).toMatchObject(expected);
  });
  it('null for an unknown dispute, one without an agent, one not opened yet, and one whose checkout has no reference', async () => {
    await put('b', { agentPurchase: undefined });
    await put('c', { state: 'received', agentPurchase: undefined });
    await seedCheckout(db, { checkoutId: 'CHK-TEST-000002' });
    await put('d', { checkoutId: 'CHK-TEST-000002' });
    for (const id of ['PDS-none', 'PDS-b', 'PDS-c', 'PDS-d', null]) expect(await reader.get(id)).toBeNull();
    expect(await reader.listAgentDisputes()).toEqual([]);
  });
  it('lists every agent dispute, at most eight views at a time, and writes nothing', async () => {
    for (let i = 0; i < 30; i++) await put(`l${i}`);
    await put('other', { agentPurchase: undefined });
    const before = stored();
    let running = 0; let most = 0;
    const slow = new Proxy(db, { get: (t, k) => (k !== 'getById' ? (typeof t[k] === 'function' ? t[k].bind(t) : t[k]) : async (...a) => {
      most = Math.max(most, ++running); await new Promise(r => setTimeout(r, 1));
      try { return await t.getById(...a); } finally { running--; }
    }) });
    const rows = await createAgentDisputeReader({ getDb: () => slow }).listAgentDisputes();
    expect(rows.map(r => r.disputeId).sort()).toEqual(Array.from({ length: 30 }, (_, i) => `PDS-l${i}`).sort());
    expect(most).toBe(8);
    expect(stored()).toBe(before);
  });
});
