// backend/services/kya/liability/boot.js
/** The one composition of the liability part (plan K4 Task 4). KYA's boot reaches it only through a dynamic import, so a broken rules
 *  file switches off liability and nothing else. The evidence is there even when the cases are off: Payments' disputes ask for it, and
 *  it needs neither migration 033 nor the reader. Nothing is imported from Payments: the gateway passes the reader in. */
import { KYA_K4_TABLES, isMissingKyaK4Table } from '../k4-tables.js';
import { safeErrorCode } from '../constants.js';
import { STORE_TIMEOUT_MS, withTimeout } from '../timeouts.js';
import { requestIdOfCheckout, verificationIdFor } from '../ids.js';
import { createKyaRiskEvents } from '../risk-events.js';
import { AgentEvidence } from './agent-evidence.js';
import { ReserveLedger } from './reserve-ledger.js';
import { LiabilityService } from './service.js';
import { loadLiabilityReview } from './review-rule.js';

/** The K2 row of a checkout from KYA's own store; null for a checkout that is not an agent's. */
export const verificationReader = (stores) => async (checkoutId) => {
  const requestId = requestIdOfCheckout(checkoutId);
  return requestId ? stores.verifications.get(verificationIdFor(requestId)) : null;
};

/** The list reads every dispute on an agent purchase. */
const LIST_TIMEOUT_MS = 30000;
/** The reader with bounded waits: a read that never settles must not hold a case's lock forever. */
const bounded = (reader) => ({
  get: (id) => withTimeout(reader.get(id), STORE_TIMEOUT_MS, 'kya_store_timeout'), listAgentDisputes: () => withTimeout(reader.listAgentDisputes(), LIST_TIMEOUT_MS, 'kya_store_timeout')
});

/** `services`: those of buildKyaServices. Does not start the sweep. -> { liability: { evidence, service }, status }. */
export async function startLiability({ env = {}, getDb, services, verificationOf = verificationReader(services.stores), disputeReader = null, getAudit = () => null, step = (work) => work(), clock = Date.now, log = undefined }) {
  const { stores, hasher } = services;
  const evidence = new AgentEvidence({ stores, hasher, verificationOf });
  const off = (reason) => ({ liability: { evidence, service: null }, status: { enabled: false, reason } });
  if (String(env.KYA_LIABILITY ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  if (typeof disputeReader?.get !== 'function' || typeof disputeReader.listAgentDisputes !== 'function') return off('dispute_reader_missing');
  let reviewRule;
  try { reviewRule = loadLiabilityReview(); } catch (err) { return off(`config_invalid:${safeErrorCode(err)}`); }
  try { await step(async () => { for (const [table, pk] of Object.entries(KYA_K4_TABLES)) await getDb().getById(table, pk, 'boot-probe'); }); } catch (err) { return off(isMissingKyaK4Table(err) ? 'migration_033_missing' : `db_probe_failed:${safeErrorCode(err)}`); }
  const service = new LiabilityService({
    store: stores.liability, operators: stores.operators, requests: stores.requests, evidence, disputes: bounded(disputeReader), ledger: new ReserveLedger({ getDb, hasher, clock }), riskEvents: createKyaRiskEvents({ getDb, clock }), reviewRule, getAudit, clock, ...(log ? { log } : {})
  });
  return { liability: { evidence, service }, status: { enabled: true, reason: null } };
}
