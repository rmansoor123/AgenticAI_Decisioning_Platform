import { describe, it, expect, vi } from 'vitest';
import { createScanPreparers } from '../scanners/scan-preparers.js';
import { ForensicsUnavailableError } from '../media-forensics/forensics-client.js';
import { DocumentReadError } from '../media-forensics/document-reader.js';
import { MediaError } from '../media-forensics/media.js';
import { LayerSkippedError } from '../../../agents/core/safety/constants.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TD3 = ['P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<', 'L898902C36UTO7408122F1204159ZE184226B<<<<<10'];
const NOW = Date.parse('2026-12-07T12:00:00Z');
const PHASH = 'f0e1d2c3b4a59687';

const FORENSICS = {
  format: 'PNG', width: 1, height: 1, bytes: 68, sha256: 'x',
  exif: { present: false, make: null, model: null, software: 'Adobe Photoshop 25.0', dateTimeOriginal: '2020:01:01 00:00:00', anomalies: ['no_exif', 'editing_software'] },
  ela: { computed: true, meanDiff: 1.2, maxBlockDiff: 30, blockRatio: 4.2, suspicious: true },
  hashes: { phash: PHASH, dhash: '0000000000000000' },
  c2pa: { present: true, validationState: 'Valid', aiGenerated: true, digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia', claimGenerator: 'gen/1', issues: [] },
  errors: []
};

function setup({ forensics = async () => structuredClone(FORENSICS), findSimilar, reader, vector } = {}) {
  const db = fakeQueryDb();
  const forensicsClient = { analyze: vi.fn(forensics) };
  const phashIndex = {
    findSimilar: vi.fn(findSimilar || (async () => [{ imageId: 'IMG-OTHER', sellerId: 'SEL-2', phash: PHASH, distance: 1 }])),
    add: vi.fn(async () => {})
  };
  const documentReader = { read: vi.fn(reader || (async () => ({ mrzLines: TD3, fullName: 'ANNA MARIA ERIKSSON', dateOfBirth: '1974-08-12', documentNumber: 'L898902C3', expiryDate: '2012-04-15', documentType: 'PASSPORT' }))) };
  const vectorClient = vector || { search: vi.fn(async () => []), ingest: vi.fn(async () => ({})) };
  const preparers = createScanPreparers({ getDb: () => db, forensicsClient, phashIndex, documentReader, vectorClient, clock: () => NOW });
  return { db, preparers, forensicsClient, phashIndex, documentReader, vectorClient };
}
const scan = (checkpoint, targetId) => ({ scanId: 'SCN-000000000001', checkpoint, targetId, sellerId: null, status: 'processing' });

describe('listing preparer', () => {
  it('builds the listing text and category price stats excluding the listing itself', async () => {
    const { db, preparers } = setup();
    await db.insert('listings', 'listing_id', 'LST-1', { listingId: 'LST-1', sellerId: 'SEL-1', title: 'iPhone 15 Pro', category: 'Electronics', price: 100, currency: 'USD', description: 'Brand new, sealed.' });
    for (const [i, price] of [200, 300, 400, -5, 'abc', 0].entries()) {
      await db.insert('listings', 'listing_id', `LST-X${i}`, { listingId: `LST-X${i}`, category: 'Electronics', price });
    }
    await db.insert('listings', 'listing_id', 'LST-OTHER', { listingId: 'LST-OTHER', category: 'Toys', price: 1 });
    const p = await preparers.listing(scan('listing', 'LST-1'));
    expect(p.content).toBe('Title: iPhone 15 Pro\nCategory: Electronics\nPrice: 100 USD\nDescription: Brand new, sealed.');
    expect(p.contentType).toBe('text');
    expect(p.sellerId).toBe('SEL-1');
    expect(p.context.listing).toEqual({ price: 100, category: 'Electronics', title: 'iPhone 15 Pro' });
    expect(p.context.priceStats).toEqual({ median: 300, n: 3 });
    expect(p.context.cacheDiscriminator).toBe('300|3');
    expect(p.caseContent).toBe(p.content);
    const q = db.calls.find(c => c.op === 'query' && c.table === 'listings');
    expect(q).toMatchObject({ where: "data->>'category' = ?", params: ['Electronics'], limit: 500 });
  });

  it('caps the content at 8000 characters and averages an even median', async () => {
    const { db, preparers } = setup();
    await db.insert('listings', 'listing_id', 'LST-1', { listingId: 'LST-1', title: 'T', category: 'C', price: 1, currency: 'USD', description: 'x'.repeat(20000) });
    await db.insert('listings', 'listing_id', 'LST-2', { category: 'C', price: 10 });
    await db.insert('listings', 'listing_id', 'LST-3', { category: 'C', price: 20 });
    const p = await preparers.listing(scan('listing', 'LST-1'));
    expect(p.content.length).toBe(8000);
    expect(p.context.priceStats).toEqual({ median: 15, n: 2 });
  });

  it('missing target → { missing: true }', async () => {
    const { preparers } = setup();
    for (const cp of ['listing', 'image', 'document', 'review']) {
      expect(await preparers[cp](scan(cp, 'NOPE'))).toEqual({ missing: true });
    }
  });
});

describe('review preparer', () => {
  const review = (id, over = {}) => ({ check_id: id, sellerId: 'SEL-1', reviewerAccount: 'acct-a', rating: 5, reviewText: 'Great product, fast shipping', createdAt: new Date(NOW - 3600_000).toISOString(), ...over });

  it('counts the reviewer network excluding self and keeps only cross-account duplicates', async () => {
    const vector = {
      search: vi.fn(async () => [
        { id: 'REV-1', score: 1, metadata: { reviewerAccount: 'acct-a' } },          // self
        { id: 'REV-SAME', score: 0.99, metadata: { reviewerAccount: 'acct-a' } },    // same account
        { id: 'REV-DUP', score: 0.95, metadata: { reviewerAccount: 'acct-b' } },     // keep
        { id: 'REV-LOW', score: 0.5, metadata: { reviewerAccount: 'acct-c' } }       // too dissimilar
      ]),
      ingest: vi.fn(async () => ({}))
    };
    const { db, preparers } = setup({ vector });
    await db.insert('review_checks', 'check_id', 'REV-1', review('REV-1'));
    await db.insert('review_checks', 'check_id', 'REV-2', review('REV-2'));
    await db.insert('review_checks', 'check_id', 'REV-3', review('REV-3', { reviewerAccount: 'acct-z' }));
    await db.insert('review_checks', 'check_id', 'REV-4', review('REV-4', { reviewerAccount: 'acct-z', createdAt: new Date(NOW - 3 * 86400_000).toISOString() }));
    await db.insert('review_checks', 'check_id', 'REV-5', review('REV-5', { sellerId: 'SEL-OTHER' }));
    const p = await preparers.review(scan('review', 'REV-1'));
    expect(p.content).toBe('Great product, fast shipping');
    expect(p.contentType).toBe('text');
    expect(p.sellerId).toBe('SEL-1');
    expect(p.context.review).toEqual({ rating: 5 });
    expect(p.context.reviewerNetwork).toEqual({ sellerReviewsLast24h: 2, reviewerReviewsForSeller: 1 });
    expect(p.context.reviewDuplicates).toEqual([{ checkId: 'REV-DUP', reviewerAccount: 'acct-b', score: 0.95 }]);
    expect(p.context.cacheDiscriminator).toMatch(/^[0-9a-f]{16}$/);
    expect(vector.search).toHaveBeenCalledWith('review_texts', 'Great product, fast shipping', 10);
    expect(vector.ingest).not.toHaveBeenCalled();
    await p.afterCheck();
    expect(vector.ingest).toHaveBeenCalledWith('review_texts', [{ id: 'REV-1', text: 'Great product, fast shipping', metadata: { reviewerAccount: 'acct-a', sellerId: 'SEL-1' } }]);
  });

  it('a vector error → duplicatesUnavailable and still prepared', async () => {
    const vector = { search: vi.fn(async () => { throw new Error('vector down'); }), ingest: vi.fn() };
    const { db, preparers } = setup({ vector });
    await db.insert('review_checks', 'check_id', 'REV-1', review('REV-1'));
    const p = await preparers.review(scan('review', 'REV-1'));
    expect(p.context.reviewDuplicates).toEqual([]);
    expect(p.summary.duplicatesUnavailable).toBe(true);
  });
});

describe('image preparer', () => {
  const image = { sellerId: 'SEL-1', imageType: 'PRODUCT', imageData: `data:image/png;base64,${PNG_1x1}` };

  it('builds a byte-free forensic summary, descriptor content and phash matches excluding the seller', async () => {
    const { db, preparers, forensicsClient, phashIndex } = setup();
    await db.insert('seller_images', 'image_id', 'IMG-1', image);
    const p = await preparers.image(scan('image', 'IMG-1'));
    expect(p.contentType).toBe('image');
    expect(p.sellerId).toBe('SEL-1');
    expect(p.content).toMatch(/^image sha256=[0-9a-f]{64} mime=image\/png bytes=\d+ seller=SEL-1 type=PRODUCT$/);
    expect(forensicsClient.analyze).toHaveBeenCalledWith({ dataBase64: PNG_1x1, mimeType: 'image/png' });
    expect(phashIndex.findSimilar).toHaveBeenCalledWith(PHASH, { excludeSellerId: 'SEL-1' });
    expect(p.context.phashMatches).toEqual([{ imageId: 'IMG-OTHER', sellerId: 'SEL-2', phash: PHASH, distance: 1 }]);
    expect(p.context.forensics).toEqual(FORENSICS);
    expect(p.context.media).toEqual([{ mimeType: 'image/png', dataUrl: `data:image/png;base64,${PNG_1x1}` }]);
    expect(p.context.forensicSummary).toEqual({
      c2pa: 'ai_generated', c2paValidation: 'Valid', exifAnomalies: ['no_exif', 'editing_software'], software: 'Adobe Photoshop 25.0',
      ela: 'suspicious', elaBlockRatio: 4.2, reusedAcrossSellers: 1
    });
    expect(p.context.cacheDiscriminator).toMatch(/^[0-9a-f]{16}$/);
    const summaryJson = JSON.stringify(p.summary);
    expect(summaryJson).not.toMatch(/base64|dataUrl|dataBase64/);
    expect(summaryJson).not.toContain(PNG_1x1.slice(0, 20));
    expect(p.summary).toMatchObject(p.context.forensicSummary);
    expect(JSON.stringify(p.caseContent)).not.toMatch(/base64/);
    expect(phashIndex.add).not.toHaveBeenCalled();
    await p.afterCheck();
    expect(phashIndex.add).toHaveBeenCalledWith({ imageId: 'IMG-1', sellerId: 'SEL-1', phash: PHASH });
  });

  it('different forensic summaries give different cache discriminators', async () => {
    const a = setup();
    await a.db.insert('seller_images', 'image_id', 'IMG-1', image);
    const b = setup({ findSimilar: async () => [] });
    await b.db.insert('seller_images', 'image_id', 'IMG-1', image);
    const pa = await a.preparers.image(scan('image', 'IMG-1'));
    const pb = await b.preparers.image(scan('image', 'IMG-1'));
    expect(pa.context.cacheDiscriminator).not.toBe(pb.context.cacheDiscriminator);
  });

  it('forensics unavailable → forensicsUnavailable, no phash lookup, still prepared with the image for the judge', async () => {
    const { db, preparers, phashIndex } = setup({ forensics: async () => { throw new ForensicsUnavailableError('down'); } });
    await db.insert('seller_images', 'image_id', 'IMG-1', image);
    const p = await preparers.image(scan('image', 'IMG-1'));
    expect(p.context.forensics).toBeNull();
    expect(p.context.phashMatches).toEqual([]);
    expect(p.summary.forensicsUnavailable).toBe(true);
    expect(p.context.media).toHaveLength(1);
    expect(phashIndex.findSimilar).not.toHaveBeenCalled();
    await p.afterCheck?.();
    expect(phashIndex.add).not.toHaveBeenCalled();
  });

  it('a pHash index error → phashUnavailable with no matches', async () => {
    const { db, preparers } = setup({ findSimilar: async () => { throw new Error('redis down'); } });
    await db.insert('seller_images', 'image_id', 'IMG-1', image);
    const p = await preparers.image(scan('image', 'IMG-1'));
    expect(p.context.phashMatches).toEqual([]);
    expect(p.summary.phashUnavailable).toBe(true);
    expect(p.context.forensicSummary.reusedAcrossSellers).toBe(0);
  });

  describe('pHash owner resolution', () => {
    const match = (imageId, sellerId) => ({ imageId, sellerId, phash: PHASH, distance: 0 });
    it('same hash under two TEMP- onboarding ids → no match', async () => {
      const { db, preparers } = setup({ findSimilar: async () => [match('IMG-B', 'TEMP-B')] });
      await db.insert('seller_images', 'image_id', 'IMG-A', { ...image, sellerId: 'TEMP-A' });
      await db.insert('seller_images', 'image_id', 'IMG-B', { ...image, sellerId: 'TEMP-B' });
      const p = await preparers.image(scan('image', 'IMG-A'));
      expect(p.context.phashMatches).toEqual([]);
      expect(p.context.forensicSummary.reusedAcrossSellers).toBe(0);
    });
    it('a match indexed under TEMP- but relinked to the same seller → no match', async () => {
      const { db, preparers } = setup({ findSimilar: async () => [match('IMG-B', 'TEMP-X')] });
      await db.insert('seller_images', 'image_id', 'IMG-A', { ...image, sellerId: 'SEL-1' });
      await db.insert('seller_images', 'image_id', 'IMG-B', { ...image, sellerId: 'SEL-1' });
      const p = await preparers.image(scan('image', 'IMG-A'));
      expect(p.context.phashMatches).toEqual([]);
    });
    it('a match owned by another real seller → match with the current owner', async () => {
      const { db, preparers } = setup({ findSimilar: async () => [match('IMG-B', 'TEMP-Y')] });
      await db.insert('seller_images', 'image_id', 'IMG-A', { ...image, sellerId: 'SEL-1' });
      await db.insert('seller_images', 'image_id', 'IMG-B', { ...image, sellerId: 'SEL-2' });
      const p = await preparers.image(scan('image', 'IMG-A'));
      expect(p.context.phashMatches).toEqual([match('IMG-B', 'SEL-2')]);
      expect(p.context.forensicSummary.reusedAcrossSellers).toBe(1);
    });
    it('looks up at most 20 owners', async () => {
      const many = Array.from({ length: 25 }, (_, i) => match(`IMG-${i}`, `SEL-${i + 10}`));
      const { db, preparers } = setup({ findSimilar: async () => many });
      await db.insert('seller_images', 'image_id', 'IMG-A', { ...image, sellerId: 'SEL-1' });
      const spy = vi.spyOn(db, 'getById');
      const p = await preparers.image(scan('image', 'IMG-A'));
      expect(spy.mock.calls.filter(c => c[0] === 'seller_images').length).toBe(1 + 20);
      expect(p.context.phashMatches).toHaveLength(25);
    });
  });

  it('invalid media throws MediaError', async () => {
    const { db, preparers } = setup();
    await db.insert('seller_images', 'image_id', 'IMG-1', { sellerId: 'SEL-1', imageData: 'not-an-image' });
    await expect(preparers.image(scan('image', 'IMG-1'))).rejects.toBeInstanceOf(MediaError);
  });
});

describe('document preparer', () => {
  const doc = { sellerId: 'SEL-1', imageType: 'ID_DOCUMENT', imageData: `data:image/png;base64,${PNG_1x1}` };
  const declared = { firstName: 'Anna Maria', lastName: 'Eriksson', dateOfBirth: '1974-08-12', documentNumber: 'L898902C3', expiryDate: '2012-04-15' };
  const seed = async (db) => {
    await db.insert('seller_images', 'image_id', 'IMG-D', doc);
    await db.insert('sellers', 'seller_id', 'SEL-1', { sellerId: 'SEL-1', idVerification: { extractedData: declared } });
  };

  it('a valid TD3 MRZ matching declared data → parsed with no mismatches', async () => {
    const { db, preparers, documentReader } = setup();
    await seed(db);
    const p = await preparers.document(scan('document', 'IMG-D'));
    expect(documentReader.read).toHaveBeenCalledWith({ dataUrl: `data:image/png;base64,${PNG_1x1}` });
    expect(p.contentType).toBe('document');
    expect(p.content).toMatch(/^document sha256=/);
    expect(p.context.document.mrz).toMatchObject({ status: 'parsed', format: 'TD3', valid: true, mismatches: [], expired: true });
    expect(p.context.forensicSummary.mrz).toEqual({ status: 'parsed', valid: true, repaired: false, mismatches: [], expired: true });
    expect(JSON.stringify(p.summary)).not.toMatch(/base64/);
  });

  it('a filler-miscounted MRZ → parsed with repaired: true in context and summary', async () => {
    const { db, preparers } = setup({ reader: async () => ({ mrzLines: [TD3[0] + '<'.repeat(6), TD3[1].replace('B<<<<<10', 'B<<<<<<<10')], fullName: 'ANNA MARIA ERIKSSON' }) });
    await seed(db);
    const p = await preparers.document(scan('document', 'IMG-D'));
    expect(p.context.document.mrz).toMatchObject({ status: 'parsed', valid: true, repaired: true });
    expect(p.context.forensicSummary.mrz).toMatchObject({ status: 'parsed', valid: true, repaired: true });
  });

  it('a realigned MRZ (inserted digit) → parsed with realigned: true in context and summary', async () => {
    const { db, preparers } = setup({ reader: async () => ({ mrzLines: [TD3[0].replace('ERIKSSON', 'ERIKSS0N'), TD3[1].replace('7408122', '74081222')], fullName: 'ANNA MARIA ERIKSSON' }) });
    await seed(db);
    const p = await preparers.document(scan('document', 'IMG-D'));
    expect(p.context.document.mrz).toMatchObject({ status: 'parsed', valid: true, repaired: true, realigned: true, mismatches: [] });
    expect(p.context.forensicSummary.mrz).toMatchObject({ status: 'parsed', valid: true, repaired: true, realigned: true });
  });

  it('a tampered MRZ → valid: false', async () => {
    const { db, preparers } = setup({ reader: async () => ({ mrzLines: [TD3[0], TD3[1].replace('7408122', '7508122')], fullName: 'ANNA MARIA ERIKSSON' }) });
    await seed(db);
    const p = await preparers.document(scan('document', 'IMG-D'));
    expect(p.context.document.mrz.status).toBe('parsed');
    expect(p.context.document.mrz.valid).toBe(false);
    expect(p.context.document.mrz.checks.dateOfBirth).toBe(false);
  });

  it('a printed name that does not contain the MRZ surname adds printed_vs_mrz:name', async () => {
    const { db, preparers } = setup({ reader: async () => ({ mrzLines: TD3, fullName: 'John Smith' }) });
    await seed(db);
    const p = await preparers.document(scan('document', 'IMG-D'));
    expect(p.context.document.mrz.mismatches).toContain('printed_vs_mrz:name');
  });

  it('declared data from the seller root (extractedData) is used when idVerification has none', async () => {
    const { db, preparers } = setup();
    await db.insert('seller_images', 'image_id', 'IMG-D', doc);
    await db.insert('sellers', 'seller_id', 'SEL-1', { extractedData: { ...declared, documentNumber: 'X1234567' } });
    const p = await preparers.document(scan('document', 'IMG-D'));
    expect(p.context.document.mrz.mismatches).toEqual(['documentNumber']);
  });

  it('no MRZ → absent', async () => {
    const { db, preparers } = setup({ reader: async () => ({ mrzLines: [], fullName: null }) });
    await seed(db);
    const p = await preparers.document(scan('document', 'IMG-D'));
    expect(p.context.document.mrz).toEqual({ status: 'absent' });
  });

  it('a reader that throws LayerSkippedError → mrz unavailable with its reason', async () => {
    const { db, preparers } = setup({ reader: async () => { throw new LayerSkippedError('document_reader', 'budget_exhausted'); } });
    await seed(db);
    const p = await preparers.document(scan('document', 'IMG-D'));
    expect(p.context.document.mrz).toEqual({ status: 'unavailable', reason: 'budget_exhausted' });
    expect(p.context.forensicSummary.mrz.status).toBe('unavailable');
  });

  it('a DocumentReadError or a generic error → unavailable', async () => {
    const a = setup({ reader: async () => { throw new DocumentReadError('refused'); } });
    await seed(a.db);
    expect((await a.preparers.document(scan('document', 'IMG-D'))).context.document.mrz).toEqual({ status: 'unavailable', reason: 'refused' });
    const b = setup({ reader: async () => { throw new Error('openai 500'); } });
    await seed(b.db);
    expect((await b.preparers.document(scan('document', 'IMG-D'))).context.document.mrz).toEqual({ status: 'unavailable', reason: 'error' });
  });
});
