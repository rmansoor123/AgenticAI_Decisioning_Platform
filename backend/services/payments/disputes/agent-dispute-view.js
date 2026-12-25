// backend/services/payments/disputes/agent-dispute-view.js
/** Read-only view of disputes on purchases made by an agent (plan K4 Task 3): the only thing the gateway hands out about them.
 *  Plain data, in process only: `purchase` (its `accountId` is there for a comparison only, ruling U23) never leaves through a route. A failed read is thrown. */
import { CheckoutStore } from '../stores.js';
import { DisputeStore, LossStore } from './stores.js';
import { purchaseOf } from './evidence.js';

const PARALLEL_VIEWS = 8;

export function createAgentDisputeReader({ getDb }) {
  const disputes = new DisputeStore({ getDb });
  const checkouts = new CheckoutStore({ getDb });
  const losses = new LossStore({ getDb });
  async function view(d) {
    const c = d?.agentPurchase === true ? await checkouts.get(d.checkoutId) : null;
    if (!c?.agentRequestRef) return null;
    const own = (await losses.listByCheckout(d.checkoutId)).filter(l => l.disputeId === d.disputeId);
    const l = own.length === 1 ? own[0] : null;   // two losses for one dispute: nothing to rely on
    return {
      disputeId: d.disputeId, checkoutId: d.checkoutId, requestRef: c.agentRequestRef, reasonCategory: d.reasonCategory, purchase: purchaseOf(c),
      state: d.state, settled: d.followUpsDone === true, attention: d.attention ?? null, amountCents: d.amountCents, currency: 'USD',
      loss: l ? { lossId: l.lossId, amountCents: l.amountCents, posted: l.posting?.status === 'posted' } : null,
      runId: d.runId ?? null, simulated: d.simulated === true
    };
  }
  return {
    /** null: unknown dispute, or not about an agent purchase. */
    get: async (disputeId) => view(await disputes.get(disputeId)),
    async listAgentDisputes() {
      const rows = await disputes.listAgentPurchases();
      const out = [];
      for (let i = 0; i < rows.length; i += PARALLEL_VIEWS) out.push(...await Promise.all(rows.slice(i, i + PARALLEL_VIEWS).map(view)));
      return out.filter(Boolean);
    }
  };
}
