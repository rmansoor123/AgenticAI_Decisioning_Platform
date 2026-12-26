// backend/gateway/__tests__/kya-agent-evidence.test.js — plan K4 Task 4, rulings U20 and U23: Payments' real evidence builder asks the real KYA
// evidence through the port exactly as server.js wires it, and KYA's boot reads Payments' disputes through the real reader. Each domain's own
// tests use a stand-in for the other; this one has none.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { fakeQueryDb } from '../../evaluation/shared/memory-query-db.js';
import { signBytes } from '../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes } from '../../agents/core/agent-identity/mandate.js';
import { trustResultOf } from '../../agents/core/agent-identity/reason-codes.js';
import { testKey } from '../../agents/core/agent-identity/__tests__/helpers.js';
import { EvidenceBuilder } from '../../services/payments/disputes/evidence.js';
import { createAgentDisputeReader } from '../../services/payments/disputes/agent-dispute-view.js';
import { PrincipalService } from '../../services/kya/principals.js';
import { MandateService } from '../../services/kya/mandates.js';
import { startKyaServices, stopKyaServices } from '../../services/kya/boot.js';
import { getKyaRuntime, setKyaRuntime } from '../../services/kya/runtime.js';
import { checkoutIdFor, verificationIdFor } from '../../services/kya/ids.js';
import { HIJACK_CONFIG } from '../../services/kya/hijack.js';
import { liabilityIdFor } from '../../services/kya/liability/service.js';
import { createAgentEvidencePort } from '../agent-evidence-port.js';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const iso = (d) => new Date(NOW + d).toISOString();
const AGENT = { agentId: 'KAG-AAAAAAAAAAAAAAAA', operatorId: 'KOP-AAAAAAAAAAAAAAAA' };
const REQ = 'KRQ-AAAAAAAAAAAAAAAA';
const CHK = checkoutIdFor(REQ);
const [PRINCIPAL, SOMEONE] = ['BYR-ABCDEFGHIJ', 'BYR-QRSTUVWXYZ'];
const DISPUTE = { disputeId: 'PDS-aaaaaaaaaaaaaaaaaaaa', checkoutId: CHK, agentPurchase: true, reasonCategory: 'fraud', state: 'lost', followUpsDone: true, attention: null, amountCents: 4999, runId: null, simulated: true };
let db; let port; let builder;

const boot = (over = {}) => startKyaServices({
  env: { KYA_HASH_KEY: 'ab'.repeat(32) }, getDb: () => db, getStreaming: async () => ({ createConsumerGroup: () => ({ poll: () => [] }), produce: async () => {} }), getStreamingBackendType: () => 'kafka', getRedis: () => null, isRedisAvailable: () => false,
  disputeReader: createAgentDisputeReader({ getDb: () => db }), createPageScore: () => null, clock: () => NOW, log: () => {}, ...over
});
/** One signed checkout through KYA's real services, and the same purchase as Payments stored it. */
async function purchase({ buyerId = PRINCIPAL } = {}) {
  const { stores, hasher } = getKyaRuntime().services;
  const principal = testKey('principal-1');
  const { credentialId } = await new PrincipalService({ stores, hasher, clock: () => NOW }).enroll({ principalId: PRINCIPAL, publicJwk: principal.publicJwk });
  const mandates = new MandateService({ stores, hasher, clock: () => NOW });
  const doc = { v: 1, credentialId, agentId: AGENT.agentId, currency: 'USD', perPurchaseCapCents: 10000, cumulativeCapCents: 20000, categories: ['electronics'], issuedAt: iso(-1000), expiresAt: iso(7 * 86400e3), nonce: 'A'.repeat(22) };
  const { ref: mandateId } = await mandates.submit({ agent: AGENT, body: { mandate: doc, principalSignature: signBytes(principal.privateKey, canonicalMandateBytes(doc)) } });
  const signed = { amountCents: 4999, currency: 'USD', counterparty: 'SLR-A1' };
  const r = await mandates.reserve({ agent: AGENT, requestId: REQ, body: { mandateId, checkoutRef: 'chk_ref_0001', category: 'electronics', ...signed } });
  await stores.keys.put({ keyId: 'k1', keyRef: 'KKY-AAAAAAAAAAAAAAAA', role: 'agent', ...AGENT, status: 'active', validFrom: iso(-86400e3), validTo: iso(86400e3) });
  await stores.operators.put({ operatorId: AGENT.operatorId, status: 'active', simulated: true, runId: null });
  await stores.requests.put({ requestId: REQ, ts: iso(0), created: NOW / 1000, totalMs: 3, verdict: trustResultOf(r.codes), codes: r.codes, keyId: 'k1', keyRef: 'KKY-AAAAAAAAAAAAAAAA', ...AGENT, mandateId, reservationId: r.reservationId ?? null });
  await stores.verifications.put({ verificationId: verificationIdFor(REQ), requestId: REQ, checkoutId: CHK, ts: iso(0), result: trustResultOf(r.codes), codes: r.codes, amountCents: 4999, currency: 'USD', decision: 'submit', outcome: null, hijack: { version: HIJACK_CONFIG.version, level: 0, signals: [], pagesRead: 3, degraded: false } });
  await db.insert('pay_checkouts', 'checkout_id', CHK, { checkoutId: CHK, ts: iso(0), buyerId, amount: 49.99, currency: 'USD', merchantId: 'SLR-A1', agentRequestRef: REQ, simulated: true });
  await db.insert('pay_disputes', 'dispute_id', DISPUTE.disputeId, { ...DISPUTE });
  await db.insert('pay_losses', 'loss_id', 'PLS-1', { lossId: 'PLS-1', checkoutId: CHK, disputeId: DISPUTE.disputeId, amountCents: 4999, posting: { status: 'posted' } });
}
const factsOf = async () => Object.fromEntries((await builder.agentFactsNow({ dispute: DISPUTE })).map(f => [f.kind, f.value]));
beforeEach(async () => {
  await stopKyaServices({ timeoutMs: 500, log: () => {} }); setKyaRuntime(null);
  db = fakeQueryDb(); dbRef.current = db;
  port = createAgentEvidencePort({ getRuntime: getKyaRuntime });
  builder = new EvidenceBuilder({ getDb: () => db, agentEvidence: port, clock: () => NOW });
});

describe('Payments asks KYA about an agent\'s purchase', () => {
  it('a clean purchase: every fact is read', async () => {
    await boot(); await purchase();
    expect(await factsOf()).toEqual({ agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2026-12-31', agent_requests: 1, charged_account: 'same' });
  });
  it('an account other than that of the mandate\'s principal was charged: Payments sees it, and nobody is proposed (U23)', async () => {
    const rt = await boot(); await purchase({ buyerId: SOMEONE });
    expect((await factsOf()).charged_account).toBe('different');
    await rt.liability.service.sweep();
    const row = await rt.services.stores.liability.get(liabilityIdFor(DISPUTE.disputeId));
    expect([row.status, row.proposal.party]).toEqual(['proposed', null]);
    expect(JSON.stringify([...db.tables.get('kya_liability')])).not.toContain('BYR-');
  });
  it('the same purchase becomes one case, its loss readable through the reader', async () => {
    const rt = await boot(); await purchase();
    await rt.liability.service.sweep(); await rt.liability.service.sweep();
    expect(rt.liability.service.status()).toMatchObject({ proposed: 1, refreshed: 0, sweepFailed: 0 });
    expect(await rt.liability.service.disputes.get(DISPUTE.disputeId)).toMatchObject({ settled: true, loss: { lossId: 'PLS-1', amountCents: 4999, posted: true } });
  });
  it('KYA not started, starting, off or without its evidence: the port throws, so nothing is stored as "no agent evidence"', async () => {
    const refused = () => Promise.all([expect(port({})).rejects.toMatchObject({ code: 'kya_unavailable' }), expect(builder.agentFactsNow({ dispute: DISPUTE })).rejects.toMatchObject({ code: 'kya_unavailable' })]);
    await db.insert('pay_checkouts', 'checkout_id', CHK, { checkoutId: CHK, ts: iso(0), buyerId: PRINCIPAL, amount: 49.99, agentRequestRef: REQ });
    await refused();
    let open; const held = new Promise(r => { open = r; });
    const starting = boot({ loadLiability: async () => { await held; return import('../../services/kya/liability/boot.js'); } });
    await new Promise(r => setTimeout(r, 5)); await refused();
    open(); await starting; await expect(port({ requestRef: REQ, checkoutId: CHK, purchase: {} })).resolves.toBeDefined();
    await stopKyaServices({ timeoutMs: 500, log: () => {} }); setKyaRuntime(null);
    await boot({ env: { KYA_HASH_KEY: '' } }); await refused();
    setKyaRuntime(null); await boot({ loadLiability: async () => { throw new Error('x'); } }); await refused();
  });
  it('KYA\'s database fails: the failure reaches Payments, and is no answer', async () => {
    await boot(); await purchase();
    const { getById } = db; db.getById = async (t, ...a) => { if (t === 'kya_requests') throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); return getById(t, ...a); };
    await expect(factsOf()).rejects.toBeInstanceOf(Error);
  });
});

describe('the wiring in server.js', () => {
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  it('passes this port to Payments and this reader to KYA, and names neither anywhere else', () => {
    expect(server).toMatch(/^await startPaymentsServices\(\{.*agentEvidence: createAgentEvidencePort\(\{ getRuntime: getKyaRuntime \}\),.*\}\);$/m);
    expect(server).toMatch(/^await startKyaServices\(\{.*disputeReader: createAgentDisputeReader\(\{ getDb: getDbOps \}\) \}\);$/m);
    for (const name of ['createAgentEvidencePort', 'createAgentDisputeReader']) expect(server.split(name)).toHaveLength(3);   // its import and its use
    expect(readFileSync(new URL('../agent-evidence-port.js', import.meta.url), 'utf8')).not.toMatch(/^import /m);
  });
});
