import { describe, it, expect } from 'vitest';
import { createScanOutcomes } from '../scanners/scan-outcomes.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const AT = new Date(NOW).toISOString();
const verdict = { verdictId: 'SV-9', action: 'block', triggeredPolicyId: 'TS-LST-PROHIBITED' };
const safety = (scanId) => ({ blocked: true, scanId, verdictId: 'SV-9', policyId: 'TS-LST-PROHIBITED', at: AT });
const setup = () => {
  const db = fakeQueryDb();
  return { db, outcomes: createScanOutcomes({ getDb: () => db, clock: () => NOW }) };
};
const row = (db, table, id) => db.tables.get(table)?.get(id)?.data;

describe('scan outcomes', () => {
  it('listing → SUSPENDED with a status history entry, other fields kept', async () => {
    const { db, outcomes } = setup();
    await db.insert('listings', 'listing_id', 'LST-1', { title: 'Oxy', price: 10, status: 'ACTIVE', statusHistory: [{ status: 'ACTIVE', at: 'x' }] });
    const r = await outcomes.listing({ scanId: 'SCN-1', checkpoint: 'listing', targetId: 'LST-1' }, { sellerId: 'SEL-1' }, verdict);
    expect(r).toEqual({ applied: true, kind: 'listing_suspended' });
    expect(row(db, 'listings', 'LST-1')).toEqual({
      title: 'Oxy', price: 10, status: 'SUSPENDED',
      statusHistory: [{ status: 'ACTIVE', at: 'x' }, { status: 'SUSPENDED', reason: 'trust_safety:TS-LST-PROHIBITED', changedBy: 'safety-scanner', at: AT }],
      safety: safety('SCN-1')
    });
  });

  it('image → hidden, other fields kept', async () => {
    const { db, outcomes } = setup();
    await db.insert('seller_images', 'image_id', 'IMG-1', { sellerId: 'SEL-1', imageType: 'PRODUCT', imageData: 'data:...' });
    const r = await outcomes.image({ scanId: 'SCN-2', checkpoint: 'image', targetId: 'IMG-1' }, { sellerId: 'SEL-1' }, verdict);
    expect(r).toEqual({ applied: true, kind: 'image_hidden' });
    expect(row(db, 'seller_images', 'IMG-1')).toEqual({ sellerId: 'SEL-1', imageType: 'PRODUCT', imageData: 'data:...', hidden: true, safety: safety('SCN-2') });
  });

  it('review → REMOVE, other fields kept', async () => {
    const { db, outcomes } = setup();
    await db.insert('review_checks', 'check_id', 'REV-1', { sellerId: 'SEL-1', reviewText: 'paid review', status: 'APPROVE', rating: 5 });
    const r = await outcomes.review({ scanId: 'SCN-3', checkpoint: 'review', targetId: 'REV-1' }, { sellerId: 'SEL-1' }, verdict);
    expect(r).toEqual({ applied: true, kind: 'review_suppressed' });
    expect(row(db, 'review_checks', 'REV-1')).toEqual({ sellerId: 'SEL-1', reviewText: 'paid review', status: 'REMOVE', rating: 5, safety: safety('SCN-3') });
  });

  it('document → image hidden and seller KYC failed; the flag is added once on repeat', async () => {
    const { db, outcomes } = setup();
    await db.insert('seller_images', 'image_id', 'IMG-D', { sellerId: 'SEL-1', imageType: 'ID_DOCUMENT', imageData: 'data:...' });
    await db.insert('sellers', 'seller_id', 'SEL-1', { businessName: 'Acme', kycVerified: true, idVerification: { isValid: true, flags: ['OTHER'], extractedData: { lastName: 'X' } } });
    const s = { scanId: 'SCN-4', checkpoint: 'document', targetId: 'IMG-D' };
    expect(await outcomes.document(s, { sellerId: 'SEL-1' }, verdict)).toEqual({ applied: true, kind: 'document_failed' });
    await outcomes.document(s, { sellerId: 'SEL-1' }, verdict);
    expect(row(db, 'seller_images', 'IMG-D')).toEqual({ sellerId: 'SEL-1', imageType: 'ID_DOCUMENT', imageData: 'data:...', hidden: true, safety: safety('SCN-4') });
    expect(row(db, 'sellers', 'SEL-1')).toEqual({
      businessName: 'Acme', kycVerified: false,
      idVerification: { isValid: false, flags: ['OTHER', 'SAFETY_DOCUMENT_FAILED'], extractedData: { lastName: 'X' } }
    });
  });

  it('document with a seller lacking idVerification creates it', async () => {
    const { db, outcomes } = setup();
    await db.insert('seller_images', 'image_id', 'IMG-D', { sellerId: 'SEL-1' });
    await db.insert('sellers', 'seller_id', 'SEL-1', { kycVerified: true });
    await outcomes.document({ scanId: 'SCN-5', checkpoint: 'document', targetId: 'IMG-D' }, {}, verdict);
    expect(row(db, 'sellers', 'SEL-1')).toEqual({ kycVerified: false, idVerification: { isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] } });
  });

  it('a missing row → target_missing and nothing written', async () => {
    const { db, outcomes } = setup();
    for (const cp of ['listing', 'image', 'document', 'review']) {
      expect(await outcomes[cp]({ scanId: 'SCN-6', checkpoint: cp, targetId: 'NOPE' }, {}, verdict)).toEqual({ applied: false, kind: 'target_missing' });
    }
    expect(db.calls.filter(c => c.op === 'update' || c.op === 'insert')).toEqual([]);
  });
});
