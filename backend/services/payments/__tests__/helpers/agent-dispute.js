// Disputes about an agent purchase, and ordinary ones, as the API shows them, for the tests of the Disputes page.
import { AGENT_FACT_KINDS, FACT_KINDS, manualPacket } from '../../../../agents/core/payment-risk/representment.js';
import { disputeDetailView } from '../../disputes/views.js';
import { phrasesFor } from '../../disputes/evidence-config.js';

export const VALUES = { three_ds: 'frictionless', liability_shift: true, cvv_result: 'match', avs_country: 'match', device_continuity: 2, shipping_continuity: 1, prior_undisputed: 3, account_age: 200, delivery: 'digital_goods', item_class: 'electronics', refund_processed: 5, amount: 49.99, order_date: '2026-12-10' };
export const GOOD = { agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: 1, charged_account: 'same' };
const factsOf = (values) => [...FACT_KINDS, ...(Object.keys(values).some(k => AGENT_FACT_KINDS.includes(k)) ? AGENT_FACT_KINDS : [])].map((kind, i) => ({ id: `F${i + 1}`, kind, value: values[kind] ?? null, available: values[kind] !== undefined && values[kind] !== null }));
/** { facts, d }: a dispute in evidence_due, as GET /disputes/:id answers it. */
export function viewOf(values, category = 'fraud', over = {}) {
  const facts = factsOf(values);
  const ev = { facts, packet: { version: 2, source: 'manual', ...manualPacket(facts, category, { phrases: phrasesFor(facts) }) }, draft: { status: 'not_requested' }, reviews: [], agentEvidence: 'read', assembledAt: '2026-12-20T12:00:00.000Z', ...over };
  const d = { disputeId: 'PDS-aaaaaaaaaaaaaaaaaaaa', checkoutId: 'CHK-1', network: 'visa', reasonCode: '10.4', reasonCategory: category, amount: 49.99, currency: 'USD', openedAt: '2026-12-20T12:00:00.000Z', dueAt: '2027-01-20T12:00:00.000Z', state: 'evidence_due', dayMs: 86400000 };
  return { facts, d: disputeDetailView(d, ev, { nowMs: Date.parse('2026-12-20T13:00:00.000Z'), escalateDays: 3 }) };
}
