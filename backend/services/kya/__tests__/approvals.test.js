// final review M8: when a first approval counts is one rule (approvals.js). What the admin view shows as waiting for a second
// reviewer is exactly what the registry accepts as the first of two.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKyaStores } from '../stores.js';
import { RegistryService } from '../registry.js';
import { loadKybData } from '../kyb.js';
import { operatorView } from '../views.js';
import { SECOND_REVIEW_TTL_MS } from '../constants.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const at = (ms) => new Date(ms).toISOString();
const B = { reviewerId: 'rev-b' };
const APPROVAL = { action: 'activate', reviewerId: 'rev-a', reasonCode: 'kyb_verified', at: at(NOW - 1000) };
/** A pending (KYB: review) or suspended operator that carries this first approval. */
async function world(status, pendingApproval) {
  const db = fakeQueryDb();
  const stores = createKyaStores({ getDb: () => db });
  const reg = new RegistryService({ stores, hasher: createKeyedHasher('ab'.repeat(32)), kybData: loadKybData(), clock: () => NOW });
  const { ref } = await reg.applyOperator({ body: { legalName: 'Nobody Ltd', country: 'GB', registryNumber: 'SR-999999', contactDomain: 'nobody.test', rootKey: testKey('approvals-root').publicJwk } });
  const op = await stores.operators.update({ ...(await stores.operators.get(ref)), status, pendingApproval });
  const second = () => (status === 'pending' ? reg.activateOperator : reg.reinstateOperator).call(reg, { operatorId: ref, reasonCode: 'kyb_verified', reviewer: B });
  return { shown: operatorView(op, NOW).pendingApproval, second };
}

describe('the first approval of two', () => {
  const reinstate = { ...APPROVAL, action: 'reinstate' };
  it.each([
    ['pending', APPROVAL], ['pending', { ...APPROVAL, at: at(NOW) }], ['suspended', reinstate], ['suspended', { ...reinstate, at: at(NOW - SECOND_REVIEW_TTL_MS + 1) }]
  ])('%s: shown, and the second reviewer completes it', async (status, approval) => {
    const w = await world(status, approval);
    expect(w.shown).toEqual({ action: approval.action, reviewerId: 'rev-a', at: approval.at });
    expect(await w.second()).toEqual({ status: 'active', pendingSecondReview: false });
  });
  it.each([
    ['none', 'pending', null], ['lapsed', 'pending', { ...APPROVAL, at: at(NOW - SECOND_REVIEW_TTL_MS) }], ['from the future', 'pending', { ...APPROVAL, at: at(NOW + 1) }], ['without a time', 'pending', { ...APPROVAL, at: 'soon' }],
    ['no reviewer', 'pending', { ...APPROVAL, reviewerId: undefined }], ['not a reviewer id', 'pending', { ...APPROVAL, reviewerId: 'Not A Reviewer!' }],
    ['of another action', 'pending', reinstate], ['of an activation, on a suspended operator', 'suspended', APPROVAL]
  ])('%s: neither shown nor counted', async (_name, status, approval) => {
    const w = await world(status, approval);
    expect(w.shown).toBeNull();
    expect(await w.second()).toEqual({ status, pendingSecondReview: true });
  });
  it('an operator in another status waits for nobody', async () => expect((await world('active', APPROVAL)).shown).toBeNull());
});
