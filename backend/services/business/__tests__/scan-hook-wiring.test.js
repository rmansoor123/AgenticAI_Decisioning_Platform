// Real seller-listing and review-integrity routers on an ephemeral-port express app (harness copied
// from case-queue/__tests__/safety-gate.test.js). db_ops and the two agents are stubbed, so no
// network or LLM calls are made; the scan requester is a stub injected through setScanRequester.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';

const tables = new Map();
const table = (t) => { if (!tables.has(t)) tables.set(t, new Map()); return tables.get(t); };
vi.mock('../../../shared/common/database.js', () => ({
  db_ops: {
    getAll: async (t) => [...table(t).values()].map(data => ({ data })),
    getById: async (t, _pk, id) => (table(t).has(id) ? { data: table(t).get(id) } : null),
    update: async (t, _pk, id, data) => { table(t).set(id, data); },
    insert: async (t, _pk, id, data) => { table(t).set(id, data); },
    count: async (t) => table(t).size
  }
}));

const agentGate = {};
const deferred = () => { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };
vi.mock('../../../agents/specialized/listing-intelligence-agent.js', () => ({
  getListingIntelligenceAgent: () => ({ reason: () => agentGate.listing.promise })
}));
vi.mock('../../../agents/specialized/review-integrity-agent.js', () => ({
  getReviewIntegrityAgent: () => ({ reason: () => agentGate.review.promise })
}));
vi.mock('../../../agents/index.js', () => ({
  sellerOnboarding: { agentId: 'SELLER_ONBOARDING', name: 'Seller Onboarding', evaluateSeller: () => agentGate.seller.promise }
}));
vi.mock('../seller-onboarding/id-verification.js', () => ({
  verifyIdWorkflow: async () => ({ success: true, workflowId: 'WF-1', assessment: { isValid: true }, steps: [] })
}));
vi.mock('../seller-onboarding/test-connections.js', () => ({ createTestSellersWithConnections: async () => ({}) }));
vi.mock('../../../streaming/streaming-factory.js', () => ({ getStreamingBackend: async () => ({ produce: () => {} }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: () => {} }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {} }) }));

const { default: listingRouter } = await import('../seller-listing/index.js');
const { default: reviewRouter } = await import('../review-integrity/index.js');
const { default: onboardingRouter } = await import('../seller-onboarding/index.js');
const { setScanRequester } = await import('../../trust-safety/scanners/scan-hooks.js');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const GIF = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const SAFETY = { blocked: true, scanId: 'SCN-1', verdictId: 'V-1', policyId: 'P-1', at: '2026-12-07T00:00:00Z' };

let server, base, requestScan, warn;
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
const send = (method, path, body) => fetch(base + path, {
  method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body)
});

beforeAll(() => {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/listing', listingRouter);
  app.use('/api/review', reviewRouter);
  app.use('/api/onboarding', onboardingRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api`;
});
afterAll(() => server.close());
beforeEach(() => {
  tables.clear();
  agentGate.listing = deferred();
  agentGate.review = deferred();
  agentGate.seller = deferred();
  requestScan = vi.fn(async () => ({ scan: { scanId: 'SCN-X' } }));
  setScanRequester({ requestScan });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { setScanRequester(null); vi.restoreAllMocks(); });

const listingBody = { listingId: 'LST-T1', sellerId: 'SEL-1', title: 'Camera', description: 'Nice', price: 100, category: 'ELECTRONICS', images: 3 };

describe('seller-listing scan hooks', () => {
  it('POST /listings requests one listing scan and returns 202', async () => {
    const res = await send('POST', '/listing/listings', listingBody);
    expect(res.status).toBe(202);
    expect(requestScan).toHaveBeenCalledTimes(1);
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'listing', targetId: 'LST-T1', sellerId: 'SEL-1', reason: 'create' });
  });

  it('POST /listings still returns 202 when the requester throws', async () => {
    setScanRequester({ requestScan: () => { throw new Error('kafka down'); } });
    const res = await send('POST', '/listing/listings', listingBody);
    expect(res.status).toBe(202);
    expect((await res.json()).listingId).toBe('LST-T1');
  });

  it('the agent decision does not overwrite a safety suspension', async () => {
    await send('POST', '/listing/listings', listingBody);
    const row = table('listings').get('LST-T1');
    table('listings').set('LST-T1', { ...row, status: 'SUSPENDED', safety: SAFETY });
    agentGate.listing.resolve({ result: { recommendation: { action: 'APPROVE' }, overallRisk: { score: 5 } } });
    await flush();
    expect(table('listings').get('LST-T1')).toMatchObject({ status: 'SUSPENDED', safety: SAFETY, riskAssessment: { decision: 'APPROVE' } });
  });

  it('the agent decision keeps an image count bumped by an upload during evaluation', async () => {
    await send('POST', '/listing/listings', listingBody);
    expect((await send('POST', '/listing/listings/LST-T1/images', { image: PNG })).status).toBe(201);
    expect(table('listings').get('LST-T1').images).toBe(4);
    agentGate.listing.resolve({ result: { recommendation: { action: 'APPROVE' }, overallRisk: { score: 5 } } });
    await flush();
    expect(table('listings').get('LST-T1')).toMatchObject({ status: 'ACTIVE', images: 4 });
  });

  it('the agent error write keeps the current image count too', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send('POST', '/listing/listings', listingBody);
    table('listings').set('LST-T1', { ...table('listings').get('LST-T1'), images: 7 });
    agentGate.listing.reject(new Error('llm down'));
    await flush();
    expect(table('listings').get('LST-T1')).toMatchObject({ status: 'PENDING_REVIEW', images: 7, riskAssessment: { decision: 'FLAG' } });
    error.mockRestore();
  });

  it('PUT /listings/:id requests an update scan', async () => {
    table('listings').set('LST-T1', { ...listingBody, status: 'ACTIVE' });
    expect((await send('PUT', '/listing/listings/LST-T1', { title: 'Camera v2' })).status).toBe(200);
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'listing', targetId: 'LST-T1', sellerId: 'SEL-1', reason: 'update' });
  });

  it('PUT /listings/:id with a body status cannot lift a safety suspension', async () => {
    table('listings').set('LST-T1', { ...listingBody, status: 'SUSPENDED', safety: SAFETY });
    const res = await send('PUT', '/listing/listings/LST-T1', { status: 'ACTIVE', title: 'Camera v2', safety: { blocked: false } });
    expect(res.status).toBe(200);
    expect(table('listings').get('LST-T1')).toMatchObject({ status: 'SUSPENDED', title: 'Camera v2', safety: SAFETY });
  });

  it('re-POSTing an existing listingId does not erase a safety suspension', async () => {
    table('listings').set('LST-T1', { ...listingBody, status: 'SUSPENDED', safety: SAFETY });
    expect((await send('POST', '/listing/listings', { ...listingBody, title: 'Camera again' })).status).toBe(202);
    expect(table('listings').get('LST-T1')).toMatchObject({ status: 'SUSPENDED', title: 'Camera again', safety: SAFETY });
    agentGate.listing.resolve({ result: { recommendation: { action: 'APPROVE' }, overallRisk: { score: 5 } } });
    await flush();
    expect(table('listings').get('LST-T1')).toMatchObject({ status: 'SUSPENDED', safety: SAFETY, riskAssessment: { decision: 'APPROVE' } });
  });

  it('PATCH status by a human overrides the suspension but keeps the safety record', async () => {
    table('listings').set('LST-T1', { ...listingBody, status: 'SUSPENDED', safety: SAFETY });
    const res = await send('PATCH', '/listing/listings/LST-T1/status', { status: 'ACTIVE', reason: 'appeal upheld' });
    expect(res.status).toBe(200);
    expect(table('listings').get('LST-T1')).toMatchObject({ status: 'ACTIVE', safety: SAFETY });
  });

  it('POST images rejects a GIF with 400 invalid_image', async () => {
    table('listings').set('LST-T1', { ...listingBody, status: 'ACTIVE' });
    const res = await send('POST', '/listing/listings/LST-T1/images', { image: `data:image/gif;base64,${GIF}` });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, error: 'invalid_image', code: 'unsupported_type' });
    expect(table('seller_images').size).toBe(0);
    expect(requestScan).not.toHaveBeenCalled();
  });

  it('POST images returns 404 for an unknown listing', async () => {
    expect((await send('POST', '/listing/listings/LST-NOPE/images', { image: PNG })).status).toBe(404);
  });

  it('POST images stores a PNG, bumps the image count and requests an image scan', async () => {
    table('listings').set('LST-T1', { ...listingBody, status: 'ACTIVE' });
    const res = await send('POST', '/listing/listings/LST-T1/images', { image: PNG, caption: 'x'.repeat(300) });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({ success: true, data: { imageId: expect.stringMatching(/^IMG-[0-9A-F]{8}$/) } });
    const img = table('seller_images').get(body.data.imageId);
    expect(img).toMatchObject({ sellerId: 'SEL-1', listingId: 'LST-T1', imageType: 'LISTING', imageData: `data:image/png;base64,${PNG}` });
    expect(img.metadata.caption).toHaveLength(200);
    expect(typeof img.metadata.uploadedAt).toBe('string');
    expect(table('listings').get('LST-T1').images).toBe(4);
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'image', targetId: body.data.imageId, sellerId: 'SEL-1', reason: 'listing_image_upload' });
  });
});

describe('review-integrity scan hooks', () => {
  beforeEach(() => { table('sellers').set('SEL-1', { sellerId: 'SEL-1' }); });

  it('POST / requests a review scan', async () => {
    const res = await send('POST', '/review', { sellerId: 'SEL-1', reviewId: 'R1', reviewerAccount: 'acct', rating: 5, reviewText: 'great' });
    expect(res.status).toBe(202);
    const { checkId } = await res.json();
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'review', targetId: checkId, sellerId: 'SEL-1', reason: 'submit' });
  });

  it('PATCH /:id/status applies the human status and keeps safety (flat row, not nested)', async () => {
    table('review_checks').set('REV-1', { check_id: 'REV-1', sellerId: 'SEL-1', status: 'REMOVE', safety: SAFETY });
    const res = await send('PATCH', '/review/REV-1/status', { status: 'APPROVE' });
    expect(res.status).toBe(200);
    const row = table('review_checks').get('REV-1');
    expect(row).toMatchObject({ check_id: 'REV-1', status: 'APPROVE', safety: SAFETY });
    expect(row).not.toHaveProperty('data');
  });

  it('the agent decision does not overwrite a safety removal', async () => {
    const { checkId } = await (await send('POST', '/review', { sellerId: 'SEL-1', reviewId: 'R1', reviewerAccount: 'acct', rating: 5, reviewText: 'great' })).json();
    table('review_checks').set(checkId, { ...table('review_checks').get(checkId), status: 'REMOVE', safety: SAFETY });
    agentGate.review.resolve({ result: { recommendation: { action: 'APPROVE' }, overallRisk: { score: 5 } } });
    await flush();
    expect(table('review_checks').get(checkId)).toMatchObject({ status: 'REMOVE', safety: SAFETY, riskAssessment: { decision: 'APPROVE' } });
  });
});

describe('seller-onboarding scan hooks', () => {
  const FAILED = { kycVerified: false, idVerification: { isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] } };

  it('POST /id-verification scans the selfie as image and the ID as document', async () => {
    const res = await send('POST', '/onboarding/id-verification', { selfieImage: PNG, idImage: PNG, sellerId: 'TEMP-1' });
    expect(res.status).toBe(200);
    const { savedImageIds } = await res.json();
    expect(requestScan).toHaveBeenCalledTimes(2);
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'image', targetId: savedImageIds.selfie, sellerId: 'TEMP-1', reason: 'id_verification' });
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'document', targetId: savedImageIds.idDocument, sellerId: 'TEMP-1', reason: 'id_verification' });
  });

  it('the agent decision does not undo a document failure', async () => {
    await send('POST', '/onboarding/sellers', { sellerId: 'SLR-T1', businessName: 'Acme', kycVerified: true });
    table('sellers').set('SLR-T1', { ...table('sellers').get('SLR-T1'), ...FAILED });
    agentGate.seller.resolve({ result: { decision: { action: 'APPROVE', confidence: 0.9 }, overallRisk: { score: 5 } } });
    await flush();
    expect(table('sellers').get('SLR-T1')).toMatchObject({ status: 'ACTIVE', ...FAILED });
  });

  it('POST /sellers fails KYC when the linked ID image was already blocked by the document scan', async () => {
    table('seller_images').set('IMG-ID', { sellerId: 'TEMP-1', imageType: 'ID_DOCUMENT', hidden: true, safety: SAFETY });
    await send('POST', '/onboarding/sellers', { sellerId: 'SLR-T2', businessName: 'Acme', idVerification: { isValid: true, extractedData: {}, savedImageIds: { idDocument: 'IMG-ID' } } });
    expect(table('sellers').get('SLR-T2')).toMatchObject({ kycVerified: false, idVerification: { isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] } });
    expect(table('seller_images').get('IMG-ID')).toMatchObject({ sellerId: 'SLR-T2', safety: SAFETY });
  });

  it('relinking TEMP- images keeps hidden/safety written by a scan outcome', async () => {
    table('seller_images').set('IMG-SELFIE', { sellerId: 'TEMP-9', imageType: 'SELFIE', hidden: false, safety: SAFETY });
    table('seller_images').set('IMG-DOC', { sellerId: 'TEMP-9', imageType: 'ID_DOCUMENT', safety: { ...SAFETY, blocked: false } });
    await send('POST', '/onboarding/sellers', { sellerId: 'SLR-T6', businessName: 'Acme', idVerification: { isValid: true, extractedData: {}, savedImageIds: { selfie: 'IMG-SELFIE', idDocument: 'IMG-DOC' } } });
    expect(table('seller_images').get('IMG-SELFIE')).toMatchObject({ sellerId: 'SLR-T6', hidden: true, safety: SAFETY });
    expect(table('seller_images').get('IMG-DOC')).toMatchObject({ sellerId: 'SLR-T6', safety: { ...SAFETY, blocked: false } });
  });

  it('relinking the ID document requests a document scan against the real seller', async () => {
    table('seller_images').set('IMG-DOC2', { sellerId: 'TEMP-8', imageType: 'ID_DOCUMENT' });
    await send('POST', '/onboarding/sellers', { sellerId: 'SLR-T7', businessName: 'Acme', idVerification: { isValid: true, extractedData: {}, savedImageIds: { idDocument: 'IMG-DOC2' } } });
    await flush();
    expect(requestScan).toHaveBeenCalledWith({ checkpoint: 'document', targetId: 'IMG-DOC2', sellerId: 'SLR-T7', reason: 'seller_linked' });
    requestScan.mockClear();
    // Already linked (not TEMP-): no rescan.
    table('seller_images').set('IMG-DOC3', { sellerId: 'SLR-T8', imageType: 'ID_DOCUMENT' });
    await send('POST', '/onboarding/sellers', { sellerId: 'SLR-T8', businessName: 'Acme', idVerification: { isValid: true, extractedData: {}, savedImageIds: { idDocument: 'IMG-DOC3' } } });
    await flush();
    expect(requestScan.mock.calls.filter(([a]) => a.reason === 'seller_linked')).toEqual([]);
  });

  it('PUT /sellers/:id cannot re-verify KYC over a document failure', async () => {
    table('sellers').set('SLR-T4', { sellerId: 'SLR-T4', status: 'ACTIVE', kycVerified: false, idVerification: { isValid: false, flags: ['OTHER', 'SAFETY_DOCUMENT_FAILED'], extractedData: { a: 1 } } });
    const res = await send('PUT', '/onboarding/sellers/SLR-T4', { kycVerified: true, idVerification: { isValid: true, extractedData: { a: 2 }, documentType: 'PASSPORT' }, businessName: 'New' });
    expect(res.status).toBe(200);
    expect(table('sellers').get('SLR-T4')).toEqual(expect.objectContaining({
      businessName: 'New', kycVerified: false,
      idVerification: { isValid: false, extractedData: { a: 2 }, documentType: 'PASSPORT', flags: ['SAFETY_DOCUMENT_FAILED'] }
    }));
  });

  it('PUT /sellers/:id keeps an existing flag list unique', async () => {
    table('sellers').set('SLR-T5', { sellerId: 'SLR-T5', kycVerified: false, idVerification: { isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] } });
    await send('PUT', '/onboarding/sellers/SLR-T5', { kycVerified: true, idVerification: { isValid: true, flags: ['SAFETY_DOCUMENT_FAILED', 'X'] } });
    expect(table('sellers').get('SLR-T5').idVerification).toEqual({ isValid: false, flags: ['SAFETY_DOCUMENT_FAILED', 'X'] });
  });

  it('PATCH status by a human stands and keeps the document failure', async () => {
    table('sellers').set('SLR-T3', { sellerId: 'SLR-T3', status: 'UNDER_REVIEW', ...FAILED });
    expect((await send('PATCH', '/onboarding/sellers/SLR-T3/status', { status: 'ACTIVE', reason: 'manual' })).status).toBe(200);
    expect(table('sellers').get('SLR-T3')).toMatchObject({ status: 'ACTIVE', ...FAILED });
  });
});
