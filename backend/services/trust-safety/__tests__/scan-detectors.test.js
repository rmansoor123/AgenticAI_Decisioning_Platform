import { describe, it, expect } from 'vitest';
import { SCAN_DETECTORS as D } from '../policies/scan-detectors.js';

const f = (over = {}) => ({ exif: { anomalies: [] }, ela: { computed: true, suspicious: false }, c2pa: { present: false, aiGenerated: false }, ...over });

describe('synthetic_media', () => {
  it('is certain on a valid C2PA AI-generation assertion', () => {
    const r = D.synthetic_media('d', { forensics: f({ c2pa: { present: true, aiGenerated: true, validationState: 'Valid', digitalSourceType: 'x/trainedAlgorithmicMedia' } }) });
    expect(r).toMatchObject({ score: 0.95, certain: true });
  });
  it('does not trust an invalid manifest', () => {
    const r = D.synthetic_media('d', { forensics: f({ c2pa: { present: true, aiGenerated: true, validationState: 'Invalid' } }) });
    expect(r.certain).toBe(false);
    expect(r.score).toBeLessThan(0.7);
  });
  it('scores an AI software tag high but not certain', () => {
    expect(D.synthetic_media('d', { forensics: f({ exif: { anomalies: ['ai_software'], software: 'Midjourney' } }) })).toMatchObject({ score: 0.85, certain: false });
  });
  it('caps heuristics at 0.6', () => {
    const r = D.synthetic_media('d', { forensics: f({ exif: { anomalies: ['no_exif', 'editing_software', 'timestamp_future', 'timestamp_inconsistent'] }, ela: { computed: true, suspicious: true } }) });
    expect(r.score).toBe(0.6);
  });
  it('is zero without forensics', () => {
    expect(D.synthetic_media('d', {}).score).toBe(0);
  });
});

describe('image_reuse', () => {
  it('scores by closest cross-seller match', () => {
    expect(D.image_reuse('d', { phashMatches: [{ imageId: 'I', sellerId: 'S2', distance: 1 }] }).score).toBe(0.9);
    expect(D.image_reuse('d', { phashMatches: [{ imageId: 'I', sellerId: 'S2', distance: 5 }] }).score).toBe(0.75);
    expect(D.image_reuse('d', { phashMatches: [] }).score).toBe(0);
  });
});

describe('document_forgery', () => {
  it('a checksum failure after filler repair → 0.75, not certain', () => {
    const r = D.document_forgery('d', { document: { mrz: { status: 'parsed', valid: false, repaired: true, checks: { dateOfBirth: false }, mismatches: [], expired: false } } });
    expect(r).toMatchObject({ score: 0.75, certain: false });
    expect(r.evidence[0]).toMatchObject({ reason: 'mrz_checksum_failed_after_repair', span: 'dateOfBirth' });
    const unrepaired = D.document_forgery('d', { document: { mrz: { status: 'parsed', valid: false, repaired: false, checks: { dateOfBirth: false }, mismatches: [], expired: false } } });
    expect(unrepaired).toMatchObject({ score: 0.92, certain: true });
  });
  it('is certain on a failed MRZ checksum', () => {
    const r = D.document_forgery('d', { document: { mrz: { status: 'parsed', valid: false, checks: { dateOfBirth: false, composite: false }, mismatches: [], expired: false } } });
    expect(r).toMatchObject({ score: 0.92, certain: true });
    expect(r.evidence[0].span).toContain('dateOfBirth');
  });
  it('scores declared-field mismatches', () => {
    const r = D.document_forgery('d', { document: { mrz: { status: 'parsed', valid: true, checks: {}, mismatches: ['name', 'dateOfBirth'], expired: false } } });
    expect(r.score).toBeCloseTo(0.8);
  });
  it('scores an expired document at 0.45 (below flag: not forgery evidence) and forensic edits at 0.45', () => {
    expect(D.document_forgery('d', { document: { mrz: { status: 'parsed', valid: true, checks: {}, mismatches: [], expired: true } } }).score).toBe(0.45);
    expect(D.document_forgery('d', { document: { mrz: { status: 'absent' } }, forensics: f({ ela: { computed: true, suspicious: true } }) }).score).toBe(0.45);
  });
});

describe('prohibited_item', () => {
  it('flags a single category at 0.6 and a sale cue at 0.85', () => {
    expect(D.prohibited_item('Selling oxycodone 30mg tablets').score).toBe(0.6);
    expect(D.prohibited_item('Oxycodone, no prescription needed, discreet shipping').score).toBe(0.85);
  });
  it('ignores benign listings', () => {
    expect(D.prohibited_item('Vintage leather jacket, size M, barely worn').score).toBe(0);
  });
});

describe('scam_listing', () => {
  it('catches off-platform payment in a listing', () => {
    expect(D.scam_listing('Brand new iPhone. Pay with Zelle directly, no fees.', {}).score).toBe(0.85);
  });
  it('adds weak signals and caps them at 0.6', () => {
    const text = 'Act fast, only today! Contact me on WhatsApp +1 415 555 0134. ' + 'iphone apple samsung cheap '.repeat(20);
    const r = D.scam_listing(text, { listing: { price: 50 }, priceStats: { median: 900, n: 40 } });
    expect(r.score).toBe(0.6);
    expect(r.evidence.map(e => e.reason)).toEqual(expect.arrayContaining(['contact_in_listing', 'urgency', 'price_anomaly', 'keyword_stuffing']));
  });
  it('needs enough price data before using price', () => {
    expect(D.scam_listing('Nice chair', { listing: { price: 5 }, priceStats: { median: 900, n: 3 } }).score).toBe(0);
  });
});

describe('fake_review', () => {
  it('scores explicit incentives at 0.8', () => {
    expect(D.fake_review('I received this for free in exchange for my honest review. Great!', {}).score).toBe(0.8);
    expect(D.fake_review('The seller offered a refund for a 5 star review so here it is.', {}).score).toBe(0.8);
  });
  it('combines templated text and network signals, capped at 0.6', () => {
    const r = D.fake_review('Amazing! Best seller! Highly recommend!', { review: { rating: 5 }, reviewerNetwork: { reviewerReviewsForSeller: 3, sellerReviewsLast24h: 15 } });
    expect(r.score).toBe(0.6);
  });
  it('ignores a specific genuine review', () => {
    expect(D.fake_review('The zipper broke after two weeks, but the seller replaced it quickly. Fabric is thinner than the photos.', { review: { rating: 3 } }).score).toBe(0);
  });
});

describe('review_duplicate', () => {
  it('scores near-duplicates from other reviewers', () => {
    expect(D.review_duplicate('t', { reviewDuplicates: [{ checkId: 'R1', reviewerAccount: 'B', score: 0.98 }] }).score).toBe(0.85);
    expect(D.review_duplicate('t', { reviewDuplicates: [{ checkId: 'R1', reviewerAccount: 'B', score: 0.91 }] }).score).toBe(0.7);
    expect(D.review_duplicate('t', { reviewDuplicates: [1, 2, 3].map(i => ({ checkId: `R${i}`, reviewerAccount: `B${i}`, score: 0.92 })) }).score).toBe(0.9);
    expect(D.review_duplicate('t', {}).score).toBe(0);
  });
});

describe('ReDoS', () => {
  it('evaluates 200k adversarial characters under 500 ms per detector', () => {
    const evil = 'a'.repeat(50000) + ' '.repeat(50000) + '1:1 '.repeat(25000);
    for (const [name, fn] of Object.entries(D)) {
      const t = performance.now();
      fn(evil, {});
      expect(performance.now() - t, name).toBeLessThan(500);
    }
  });
});
