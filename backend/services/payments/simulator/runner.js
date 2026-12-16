// backend/services/payments/simulator/runner.js — writes a planned run: ground-truth labels, then every event to Kafka in
// plan (ts) order, keyed by the buyer id. Merchants are existing sellers, read only (ruling 14).
import { rowData } from '../../../agents/core/account-security/fields.js';
import { createRng } from '../../ato/simulator/rng.js';
import { ENTITY_ID_RE } from '../constants.js';
import { PaymentsGroundTruthStore } from './ground-truth-store.js';

export const MERCHANT_SCAN = 1000;

export async function selectMerchants({ getDb, count, seed }) {
  const ids = [...new Set((await getDb().getAll('sellers', MERCHANT_SCAN, 0)).map(rowData).filter(s => s && ENTITY_ID_RE.test(String(s.sellerId))).map(s => s.sellerId))]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (ids.length < count) throw Object.assign(new Error(`only ${ids.length} seller(s) can act as merchants; ask for fewer`), { code: 'not_enough_merchants' });
  return createRng(`merchants:${seed}`).shuffle(ids).slice(0, count);
}

export async function writeRun({ plan, getDb, produce }) {
  const gt = new PaymentsGroundTruthStore({ getDb });
  for (const label of plan.labels) await gt.record(label);
  let produced = 0;
  for (const e of plan.events) { await produce(e.topic, e.key, e.value); produced++; }
  return { produced, labels: plan.labels.length };
}
