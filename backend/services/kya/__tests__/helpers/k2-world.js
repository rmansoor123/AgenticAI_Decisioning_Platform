// backend/services/kya/__tests__/helpers/k2-world.js — the parts behind the ingress for K2 tests: memory db, the real stores,
// mandate service (its real lock), executor, risk events, verification and settlement. A checkout is made by the real
// reserve(); its kya_requests row and event are written as the verifier writes them. Page scans are a stub.
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../../agents/core/agent-identity/hashing.js';
import { trustResultOf, normalizeCodes } from '../../../../agents/core/agent-identity/reason-codes.js';
import { createKyaStores } from '../../stores.js';
import { MandateService } from '../../mandates.js';
import { requestEvent } from '../../events.js';
import { newRequestId, credentialIdFor, mandateIdFor, checkoutIdFor } from '../../ids.js';
import { KYA_ACTIONS_CONFIG } from '../../actions.js';
import { HijackDetector } from '../../hijack.js';
import { FIXED_HIJACK_CONFIG as HIJACK_CONFIG } from './hijack-config.js';
import { KyaExecutor } from '../../executor.js';
import { KYA_PACK } from '../../policies/kya-pack.js';
import { createKyaRiskEvents } from '../../risk-events.js';
import { VerificationService } from '../../verification-service.js';
import { SettlementService } from '../../settlement.js';

export const NOW = Date.parse('2026-12-24T12:00:00.000Z');
export const RUN = 'KSIM-3047_20261221T1200';
export const OPERATOR = 'KOP-AAAAAAAAAAAAAAAA';
export const AGENT = 'KAG-AAAAAAAAAAAAAAAA';
export const MERCHANT = 'SLR-SECRETSHOP';
export const code = (c) => Object.assign(new Error(`SECRET detail ${MERCHANT}`), { code: c });
const HOUR = 3600e3;

/** `mode`: of all four policies. `registry` null: no safety runtime. `service`: more VerificationService arguments. */
export function k2World({ slow = true, mode = 'shadow', registry = undefined, observers = [], scan = async () => null, service = {}, settlement = {} } = {}) {
  let now = NOW;
  const clock = () => now;
  const db = fakeQueryDb({ slow });
  const getDb = () => db;
  const stores = createKyaStores({ getDb });
  const mandates = new MandateService({ stores, hasher: createKeyedHasher('ab'.repeat(32)), clock });
  const logs = []; const audits = []; const log = (m) => logs.push(m);
  const reg = registry === undefined ? { get: (id) => { const p = KYA_PACK.policies.find(x => x.policyId === id); return p ? { ...p, mode, version: 1 } : null; } } : registry;
  const executor = new KyaExecutor({ stores, getRegistry: () => reg, getControls: () => ({ isKillSwitchOn: () => false }), getAudit: () => ({ record: async (e) => { audits.push(e); } }), clock, log });
  const riskEvents = createKyaRiskEvents({ getDb, reviewFromLevel: HIJACK_CONFIG.reviewFromLevel, clock });
  const hijack = new HijackDetector({ stores, scanner: { scan }, config: HIJACK_CONFIG, clock });
  const verification = new VerificationService({ stores, hijack, executor, riskEvents, config: { ...KYA_ACTIONS_CONFIG, reviewFromLevel: HIJACK_CONFIG.reviewFromLevel }, clock, observers, log, ...service });
  const settle = new SettlementService({ stores, mandates, clock, log, ...settlement });
  const rows = (table) => [...(db.tables.get(table)?.values() ?? [])].map(r => r.data);

  async function addMandate({ name = 'm1', cap = 1000, per = 500, currency = 'USD', scope = {}, ...over } = {}) {
    const tags = { runId: RUN, simulated: true };
    const credentialId = credentialIdFor(name);
    await stores.operators.put({ operatorId: OPERATOR, status: 'active', ...tags });
    await stores.agents.put({ agentId: AGENT, operatorId: OPERATOR, status: 'active', purpose: 'shopping', categories: ['electronics'], ...tags });
    await stores.credentials.put({ credentialId, status: 'active', ...tags });
    return (await stores.mandates.put({
      mandateId: mandateIdFor(name), credentialId, agentId: AGENT, operatorId: OPERATOR, scope: { currency, perPurchaseCapCents: per, cumulativeCapCents: cap, categories: ['electronics'], ...scope },
      issuedAt: new Date(NOW - HOUR).toISOString(), expiresAt: new Date(NOW + 24 * HOUR).toISOString(), status: 'active', spentCents: 0, reservations: {}, ...tags, ...over
    })).mandateId;
  }
  let n = 0;
  /** One checkout. `store: false`: the request row is not written (yet). */
  async function checkout({ mandateId, amountCents = 100, currency = 'USD', counterparty = MERCHANT, category = 'electronics', ref = `ref_${String(n++).padStart(6, '0')}`, store = true, row: over = {} }) {
    const requestId = newRequestId();
    const r = await mandates.reserve({ agent: { agentId: AGENT, operatorId: OPERATOR }, requestId, body: { mandateId, checkoutRef: ref, amountCents, currency, counterparty, category } });
    const row = { requestId, ts: new Date(now).toISOString(), route: 'checkout', verdict: trustResultOf(r.codes), codes: normalizeCodes(r.codes), keyRef: 'KKY-AAAAAAAAAAAAAAAA', operatorId: OPERATOR, agentId: AGENT, mandateId: r.mandateId ?? null, reservationId: r.reservationId ?? null, runId: RUN, simulated: true, ...over };
    if (store) await stores.requests.put(row);
    return { requestId, checkoutId: checkoutIdFor(requestId), row, event: requestEvent(row, { amountCents: r.amountCents, currency: r.currency }), store: () => stores.requests.put(row) };
  }
  const issuer = (c, decision, over = {}) => ({ schemaVersion: 1, eventId: 'EV-1', checkoutId: c.checkoutId, runId: RUN, simulated: true, buyerId: 'BYR-SECRET', decision, ...over });
  /** What the platform's checkout service would send for it. */
  const payment = (over = {}) => ({ schemaVersion: 1, eventId: 'EV-C1', ts: new Date(now).toISOString(), runId: RUN, simulated: true, buyerId: 'BYR-SECRET', merchantId: MERCHANT, amount: { value: 1, currency: 'USD' }, ip: '192.0.2.1', ...over });
  return { db, getDb, stores, mandates, executor, hijack, verification, settlement: settle, logs, audits, rows, addMandate, checkout, issuer, payment, clock, advance: (ms) => { now += ms; } };
}
