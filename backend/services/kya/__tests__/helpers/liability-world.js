// backend/services/kya/__tests__/helpers/liability-world.js — many disputes, one operator each run, the real liability service, stores and reserve
// ledger on a memory database. The test file mocks the database factory and hands in the object it reads (`dbRef`).
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../../agents/core/agent-identity/hashing.js';
import { createKyaStores } from '../../stores.js';
import { createKyaRiskEvents } from '../../risk-events.js';
import { ReserveLedger } from '../../liability/reserve-ledger.js';
import { LiabilityService, liabilityIdFor } from '../../liability/service.js';

export const NOW = Date.parse('2026-12-24T12:00:00.000Z');
export const HASHER = createKeyedHasher('ab'.repeat(32));
export const OP = 'KOP-AAAAAAAAAAAAAAAA';
export const [ANA, BEN, CAZ] = ['ana', 'ben', 'caz'].map(reviewerId => ({ reviewerId }));
export const OUTSIDE = Object.freeze({ found: true, codes: ['over_per_purchase_cap'], signatureVerified: true, mandateSignature: 'valid', scope: 'out_of_scope', keyCompromise: 'none', hijackSignal: false,
  reservation: 'none', compared: { amount: 'same', currency: 'same', counterparty: 'not_compared', account: 'same' }, conflicts: [], totalRace: false });

/** `requests`: the runs KYA's request log knows. `w.disputes` and `w.facts` (by dispute id) may be changed by the test. */
export function liabilityWorld({ dbRef, db = fakeQueryDb(), runs = [], reader = {}, ...options }) {
  dbRef.current = db;
  const stores = createKyaStores({ getDb: () => dbRef.current });
  const w = { db, stores, now: NOW, audit: [], logs: [], disputes: [], facts: {}, runs };
  w.build = () => {
    const service = new LiabilityService({
      store: stores.liability, operators: stores.operators, requests: { runIdsSince: async () => [...w.runs] },
      evidence: { forLiability: async (d) => { const facts = w.facts[d.disputeId] ?? OUTSIDE; if (facts instanceof Error) throw facts; return { facts, refs: { operatorId: d.operatorId ?? OP, requestId: 'KRQ-AAAAAAAAAAAAAAAA' } }; } },
      disputes: { get: async (id) => w.disputes.find(d => d.disputeId === id) ?? null, listAgentDisputes: async () => [...w.disputes], ...reader },
      ledger: new ReserveLedger({ getDb: () => dbRef.current, hasher: HASHER, clock: () => w.now }), riskEvents: createKyaRiskEvents({ getDb: () => dbRef.current, clock: () => w.now }),
      getAudit: () => ({ record: async (e) => { w.audit.push(e); } }), clock: () => w.now, log: (m) => w.logs.push(m), ...options
    });
    return service;
  };
  w.svc = w.build();
  w.dispute = (n, over = {}) => {
    const d = { disputeId: `PDS-${String(n).padStart(20, 'a')}`, checkoutId: `CHK-${n}`, state: 'lost', settled: true, attention: null, amountCents: 4999, currency: 'USD', reasonCategory: 'fraud', loss: { lossId: `PLS-${n}`, amountCents: 4999, posted: true }, purchase: { counterparty: 'SLR-SECRET', accountId: 'BYR-SECRETPERSON' }, runId: null, simulated: true, ...over };
    w.disputes.push(d);
    return d;
  };
  w.operator = (over = {}) => stores.operators.put({ operatorId: OP, status: 'active', simulated: true, runId: null, ...over });
  w.row = (d) => stores.liability.get(liabilityIdFor(d.disputeId));
  w.at = async (d) => ({ liabilityId: liabilityIdFor(d.disputeId), version: (await w.row(d)).version });
  w.confirm = async (d, reviewer = ANA, party = 'operator', reasonCode = 'evidence_reviewed') => w.svc.confirm({ ...(await w.at(d)), party, reasonCode, reviewer });
  w.recover = async (d, reviewer = BEN) => w.svc.recover({ ...(await w.at(d)), reviewer });
  w.reverse = async (d, reviewer = CAZ) => w.svc.reverse({ ...(await w.at(d)), reasonCode: 'assigned_in_error', reviewer });
  w.deposit = (amountUsd = 1000, depositRef = 'deposit-0001', operatorId = OP) => w.svc.deposit({ operatorId, amountUsd, depositRef, reviewer: ANA });
  w.rows = (table) => [...(db.tables.get(table)?.values() ?? [])].map(r => r.data);
  w.writes = () => db.calls.filter(c => ['insert', 'update', 'delete'].includes(c.op)).length;
  return w;
}
