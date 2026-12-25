// backend/services/payments/simulator/dispute-writer.js — produces a plan's chargebacks on the compressed clock (plan P3
// ruling 4): each at start + delayDays x dayMs, stamped openedAt = its production time and dueAt = openedAt + responseDays x
// dayMs, keyed by the checkout id. The process must stay alive until the last one (the CLI prints when that is); an
// interrupted run leaves the remaining chargebacks unproduced (re-run with a new seed, or clean the run up).
import { DISPUTES_TOPIC } from '../constants.js';
import { validDayMs } from '../../../agents/core/payment-risk/disputes.js';
import { CURRENCY } from '../../../agents/core/payment-risk/vocabulary.js';

export async function writeDisputes({ plan, produce, dayMs, now = Date.now, sleep = (ms) => new Promise(r => setTimeout(r, ms)) }) {
  if (!validDayMs(dayMs)) throw Object.assign(new Error('invalid_day_ms'), { code: 'invalid_day_ms' });
  const start = now();
  let produced = 0;
  for (const d of plan.disputes) {   // already in delay order
    const wait = start + d.delayDays * dayMs - now();
    if (wait > 0) await sleep(wait);
    const openedMs = now();
    await produce(DISPUTES_TOPIC, d.checkoutId, {
      schemaVersion: 1, eventId: d.eventId, disputeRef: d.disputeRef, checkoutId: d.checkoutId, runId: plan.runId, simulated: true,
      network: d.network, reasonCode: d.reasonCode, amount: { value: d.amount, currency: CURRENCY },
      openedAt: new Date(openedMs).toISOString(), dueAt: new Date(openedMs + d.responseDays * dayMs).toISOString(), dayMs
    });
    produced++;
  }
  return { produced };
}
