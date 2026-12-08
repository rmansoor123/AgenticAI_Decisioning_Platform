import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  setScanRequester, requestScanSafely, preserveSafetyState,
  afterListingCreate, afterIdVerification, afterReviewSubmit, applyDocumentFailure, isBlockedIdDocument
} from '../scanners/scan-hooks.js';

const flush = () => new Promise(r => setImmediate(r));
const SAFETY = { blocked: true, scanId: 'SCN-1', verdictId: 'V-1', policyId: 'P-1', at: '2026-12-07T00:00:00Z' };

describe('requestScanSafely', () => {
  let warn;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); delete process.env.SAFETY_SCANNERS_ENABLED; });
  afterEach(() => { setScanRequester(null); warn.mockRestore(); delete process.env.SAFETY_SCANNERS_ENABLED; });

  it('calls the requester and returns undefined synchronously', async () => {
    const requestScan = vi.fn(async () => ({ scan: { scanId: 'SCN-1' } }));
    setScanRequester({ requestScan });
    expect(requestScanSafely({ checkpoint: 'listing', targetId: 'LST-1', sellerId: 'S1', reason: 'create' })).toBeUndefined();
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'listing', targetId: 'LST-1', sellerId: 'S1', reason: 'create' });
  });

  it('never throws when the requester rejects', async () => {
    setScanRequester({ requestScan: vi.fn(async () => { throw new Error('db down'); }) });
    expect(() => requestScanSafely({ checkpoint: 'review', targetId: 'REV-1', reason: 'submit' })).not.toThrow();
    await flush();
    expect(warn).toHaveBeenCalled();
  });

  it('never throws when the requester throws synchronously', () => {
    setScanRequester({ requestScan: () => { throw new Error('boom'); } });
    expect(requestScanSafely({ checkpoint: 'image', targetId: 'IMG-1', reason: 'x' })).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('is a no-op without a requester', () => {
    setScanRequester(null);
    expect(requestScanSafely({ checkpoint: 'listing', targetId: 'LST-1', reason: 'create' })).toBeUndefined();
  });

  it('is a no-op when SAFETY_SCANNERS_ENABLED=false', () => {
    const requestScan = vi.fn(async () => ({}));
    setScanRequester({ requestScan });
    process.env.SAFETY_SCANNERS_ENABLED = 'false';
    requestScanSafely({ checkpoint: 'listing', targetId: 'LST-1', reason: 'create' });
    expect(requestScan).not.toHaveBeenCalled();
  });
});

describe('hook helpers', () => {
  let requestScan;
  beforeEach(() => { requestScan = vi.fn(async () => ({})); setScanRequester({ requestScan }); });
  afterEach(() => setScanRequester(null));

  it('afterListingCreate requests a listing scan', () => {
    afterListingCreate({ listingId: 'LST-1', sellerId: 'S1' });
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'listing', targetId: 'LST-1', sellerId: 'S1', reason: 'create' });
  });

  it('afterIdVerification scans the selfie as image and the ID as document', () => {
    afterIdVerification({ sellerId: 'S1', selfieImageId: 'IMG-A', idImageId: 'IMG-B' });
    expect(requestScan).toHaveBeenCalledTimes(2);
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'image', targetId: 'IMG-A', sellerId: 'S1', reason: 'id_verification' });
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'document', targetId: 'IMG-B', sellerId: 'S1', reason: 'id_verification' });
  });

  it('afterReviewSubmit requests a review scan', () => {
    afterReviewSubmit({ checkId: 'REV-1', sellerId: 'S1' });
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'review', targetId: 'REV-1', sellerId: 'S1', reason: 'submit' });
  });
});

describe('preserveSafetyState', () => {
  it('returns next unchanged when current has no safety record', () => {
    const next = { status: 'ACTIVE', title: 't' };
    for (const kind of ['listing', 'review', 'image', 'seller']) {
      expect(preserveSafetyState(kind, { status: 'EVALUATING' }, next)).toBe(next);
      expect(preserveSafetyState(kind, null, next)).toBe(next);
    }
  });

  it('listing: carries safety and forces SUSPENDED when blocked', () => {
    const history = [{ status: 'SUSPENDED', changedBy: 'safety-scanner' }];
    const out = preserveSafetyState('listing', { status: 'SUSPENDED', safety: SAFETY, statusHistory: history }, { status: 'ACTIVE', riskAssessment: { decision: 'APPROVE' } });
    expect(out).toMatchObject({ status: 'SUSPENDED', safety: SAFETY, riskAssessment: { decision: 'APPROVE' }, statusHistory: history });
  });

  it('review: forces REMOVE when blocked', () => {
    expect(preserveSafetyState('review', { safety: SAFETY }, { status: 'APPROVE' })).toMatchObject({ status: 'REMOVE', safety: SAFETY });
  });

  it('image: forces hidden when blocked', () => {
    expect(preserveSafetyState('image', { hidden: true, safety: SAFETY }, { sellerId: 'S1', hidden: false })).toMatchObject({ hidden: true, safety: SAFETY, sellerId: 'S1' });
  });

  it('carries a non-blocking safety record without forcing fields', () => {
    const safety = { blocked: false, scanId: 'SCN-2' };
    expect(preserveSafetyState('listing', { safety }, { status: 'ACTIVE' })).toEqual({ status: 'ACTIVE', safety });
  });

  it('overrides a client-supplied safety record with the stored one', () => {
    expect(preserveSafetyState('listing', { safety: SAFETY }, { status: 'ACTIVE', safety: { blocked: false } }, { forceFields: false }).safety).toEqual(SAFETY);
  });

  it('forceFields:false keeps safety but lets a human status change stand', () => {
    expect(preserveSafetyState('listing', { status: 'SUSPENDED', safety: SAFETY }, { status: 'ACTIVE' }, { forceFields: false })).toEqual({ status: 'ACTIVE', safety: SAFETY });
    expect(preserveSafetyState('review', { safety: SAFETY }, { status: 'APPROVE' }, { forceFields: false })).toEqual({ status: 'APPROVE', safety: SAFETY });
  });

  it('seller: re-imposes the failed document (safety.documentFailed)', () => {
    const current = { kycVerified: false, safety: { ...SAFETY, documentFailed: true }, idVerification: { isValid: false } };
    const out = preserveSafetyState('seller', current, { kycVerified: true, status: 'ACTIVE', idVerification: { isValid: true, extractedData: { a: 1 } } });
    expect(out).toMatchObject({ kycVerified: false, status: 'ACTIVE', idVerification: { isValid: false, extractedData: { a: 1 } }, safety: current.safety });
    expect(out.idVerification.flags).toContain('SAFETY_DOCUMENT_FAILED');
  });

  it('seller: re-imposes the failed document from the outcome flag (no safety record on the seller row)', () => {
    const current = { kycVerified: false, idVerification: { isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] } };
    const out = preserveSafetyState('seller', current, { kycVerified: true, idVerification: { isValid: true } });
    expect(out.kycVerified).toBe(false);
    expect(out.idVerification).toEqual({ isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] });
  });

  it('seller: blocked without documentFailed leaves KYC fields alone', () => {
    const out = preserveSafetyState('seller', { safety: SAFETY }, { kycVerified: true, idVerification: { isValid: true } });
    expect(out).toEqual({ kycVerified: true, idVerification: { isValid: true }, safety: SAFETY });
  });

  it('seller forceFields:false keeps the KYC state the human did not touch', () => {
    const current = { kycVerified: false, idVerification: { isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] } };
    const next = { ...current, status: 'ACTIVE' };
    expect(preserveSafetyState('seller', current, next, { forceFields: false })).toEqual(next);
  });

  it('rejects an unknown kind', () => {
    expect(() => preserveSafetyState('order', { safety: SAFETY }, {})).toThrow(/kind/);
  });
});

describe('document failure helpers', () => {
  it('applyDocumentFailure turns KYC off and flags the ID once', () => {
    const out = applyDocumentFailure({ kycVerified: true, idVerification: { isValid: true, flags: ['X'] } });
    expect(out).toEqual({ kycVerified: false, idVerification: { isValid: false, flags: ['X', 'SAFETY_DOCUMENT_FAILED'] } });
    expect(applyDocumentFailure(out).idVerification.flags).toEqual(['X', 'SAFETY_DOCUMENT_FAILED']);
    expect(applyDocumentFailure({}).idVerification).toEqual({ isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] });
  });

  it('isBlockedIdDocument is true only for a blocked ID_DOCUMENT image', () => {
    expect(isBlockedIdDocument({ imageType: 'ID_DOCUMENT', safety: SAFETY })).toBe(true);
    expect(isBlockedIdDocument({ imageType: 'SELFIE', safety: SAFETY })).toBe(false);
    expect(isBlockedIdDocument({ imageType: 'ID_DOCUMENT' })).toBe(false);
    expect(isBlockedIdDocument(null)).toBe(false);
  });
});
