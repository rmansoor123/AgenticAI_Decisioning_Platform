// plan K1 Task 8 (R7): mandates through the real ingress over HTTP — submission, scope, idempotency, principal revocation, and
// the cumulative cap under 50 parallel HTTP checkouts (the guaranteed-interleaving race and its control: mandate-service.test.js).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { signBytes } from '../../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes } from '../../../agents/core/agent-identity/mandate.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { startKyaWorld } from './helpers/kya-world.js';

const body = (mandateId, i, amountCents = 30) => ({ mandateId, checkoutRef: `chk_ref_${String(i).padStart(4, '0')}`, amountCents, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics' });

describe('mandates through the ingress', () => {
  let w; let a;
  beforeAll(async () => { w = await startKyaWorld(); a = await w.onboard(); });
  afterAll(() => w.close());
  const checkout = (b) => w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: b });

  it('submission verifies the principal signature and is idempotent', async () => {
    const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId });
    expect(m.codes).toEqual(['mandate_created']);
    const again = await w.send('POST', '/api/kya/agent/mandates', { key: a.agentKey, opId: a.opId, body: { mandate: m.doc, principalSignature: signBytes(m.principalKey.privateKey, canonicalMandateBytes(m.doc)) } });
    expect([again.codes, again.ref]).toEqual([['mandate_exists'], m.mandateId]);
    const forged = await w.send('POST', '/api/kya/agent/mandates', { key: a.agentKey, opId: a.opId, body: { mandate: { ...m.doc, cumulativeCapCents: 999999 }, principalSignature: signBytes(m.principalKey.privateKey, canonicalMandateBytes(m.doc)) } });
    expect(forged.codes).toEqual(['principal_signature_invalid']);
    const other = await w.send('POST', '/api/kya/agent/mandates', { key: a.agentKey, opId: a.opId, body: { mandate: { ...m.doc, agentId: 'KAG-AAAAAAAAAAAAAAAA' }, principalSignature: signBytes(m.principalKey.privateKey, canonicalMandateBytes({ ...m.doc, agentId: 'KAG-AAAAAAAAAAAAAAAA' })) } });
    expect(other.codes).toEqual(['mandate_agent_mismatch']);
  });
  it('in-scope checkouts reserve; a retry with the same checkoutRef is idempotent; out-of-scope is invalid', async () => {
    const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId, principalLabel: 'principal-2', principalId: 'BYR-BBBBBBBBBB' });
    expect((await checkout(body(m.mandateId, 1, 200))).codes).toEqual(['reservation_ok']);
    expect((await checkout(body(m.mandateId, 1, 200))).codes).toEqual(['reservation_existing']);
    expect((await checkout(body(m.mandateId, 1, 201))).codes).toEqual(['idempotency_conflict']);
    expect((await checkout(body(m.mandateId, 2, 501))).codes).toEqual(['over_per_purchase_cap']);
    expect((await checkout({ ...body(m.mandateId, 3), currency: 'EUR' })).codes).toEqual(['currency_mismatch']);
    expect((await checkout({ ...body(m.mandateId, 4), category: 'toys' })).codes).toEqual(['category_out_of_scope']);
    expect((await checkout(body('KMD-AAAAAAAAAAAAAAAA', 5))).codes).toEqual(['mandate_not_found']);
    expect((await w.stores.mandates.get(m.mandateId)).spentCents).toBe(200);
  });
  it('principal revocation is immediate and cannot be replayed', async () => {
    const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId, principalLabel: 'principal-3', principalId: 'BYR-CCCCCCCCCC' });
    const nonce = randomBytes(16).toString('base64url');
    const rev = await w.revokeMandate({ ...m, nonce });
    expect([rev.verdict, rev.codes]).toEqual(['verified', ['mandate_revoked_now']]);
    expect((await w.revokeMandate({ ...m, nonce })).codes).toEqual(['statement_replay']);
    expect((await checkout(body(m.mandateId, 9))).codes).toEqual(['mandate_revoked']);
    const stale = await w.revokeMandate({ ...m, revokedAt: new Date(Date.now() - 120e3).toISOString() });
    expect(stale.codes).toEqual(['statement_window']);
    const stranger = await w.revokeMandate({ ...m, principalKey: testKey('principal-9') });
    expect(stranger.codes).toEqual(['principal_signature_invalid']);
  });
});

describe('the cumulative cap under concurrency (single gateway, per-mandate lock)', () => {
  it('50 parallel HTTP checkouts of 30 cents against a 1000-cent cap: exactly 33 reserve, never more', async () => {
    const w = await startKyaWorld();
    try {
      const a = await w.onboard();
      const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId });   // cap 1000 cents, per purchase 500
      const res = await Promise.all(Array.from({ length: 50 }, (_, i) => w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: body(m.mandateId, i + 1) })));
      expect(res.filter(r => r.codes.includes('reservation_ok')).length).toBe(33);
      expect(res.filter(r => r.codes.includes('cumulative_cap_exceeded')).length).toBe(17);
      expect((await w.stores.mandates.get(m.mandateId)).spentCents).toBe(990);
    } finally { await w.close(); }
  });
});
