// backend/services/trust-safety/scanners/scan-preparers.js
/**
 * Per-checkpoint scan preparers (spec §9.2). Each loads its target row and builds what the
 * safety engine needs: `content` (text, or a byte-free media descriptor), the detector
 * `context` (field names consumed by policies/scan-detectors.js), a byte-free `summary`
 * for the Content Moderation page, and an optional `afterCheck` that indexes the item
 * (pHash / review text) only AFTER the check, so an item never matches itself.
 * Media bytes live only in `context.media` (judge vision input); they are never put in
 * `content`, `summary`, `caseContent` or the cache discriminator.
 * Returns `{ missing: true }` when the target row does not exist.
 */
import { createHash } from 'crypto';
import { parseMedia, mediaDescriptor } from '../media-forensics/media.js';
import { ForensicsUnavailableError } from '../media-forensics/forensics-client.js';
import { parseMrz, crossCheck } from '../media-forensics/mrz.js';

const MAX_LISTING_CHARS = 8000;
const DUPLICATE_MIN_SCORE = 0.9;
const DAY_MS = 24 * 60 * 60 * 1000;
const MISSING = Object.freeze({ missing: true });
const MAX_OWNER_LOOKUPS = 20;

const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const sha16 = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const str = (v, max = 120) => (typeof v === 'string' && v ? v.slice(0, max) : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function median(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Strings, numbers and booleans only: no bytes, no raw EXIF fields. */
export function buildForensicSummary(forensics, phashMatches = []) {
  const reusedAcrossSellers = new Set(phashMatches.map(m => m?.sellerId ?? m?.imageId)).size;
  if (!forensics) {
    return { c2pa: 'not_computed', c2paValidation: null, exifAnomalies: [], software: null, ela: 'not_computed', elaBlockRatio: null, reusedAcrossSellers };
  }
  const c2pa = forensics.c2pa || {};
  const ela = forensics.ela || {};
  return {
    c2pa: !c2pa.present ? 'absent' : c2pa.aiGenerated ? 'ai_generated' : 'present',
    c2paValidation: str(c2pa.validationState, 40),
    exifAnomalies: (Array.isArray(forensics.exif?.anomalies) ? forensics.exif.anomalies : []).filter(a => typeof a === 'string').slice(0, 20).map(a => a.slice(0, 40)),
    software: str(forensics.exif?.software),
    ela: ela.computed === false || ela.computed === undefined ? 'not_computed' : ela.suspicious ? 'suspicious' : 'normal',
    elaBlockRatio: num(ela.blockRatio),
    reusedAcrossSellers
  };
}

const lettersOnly = (s) => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z]/g, '');
const ICAO = { 'Ä': 'AE', 'Ö': 'OE', 'Ü': 'UE', 'ß': 'SS', 'Ø': 'OE', 'Å': 'AA', 'Æ': 'AE' };
/** True when the printed full name contains the MRZ surname (letters only, case-insensitive; plain or ICAO-transliterated). */
function printedNameContains(fullName, surname) {
  const target = lettersOnly(surname);
  if (!target) return true;
  const upper = String(fullName).toUpperCase();
  const forms = [lettersOnly(upper), lettersOnly(upper.replace(/[ÄÖÜßØÅÆ]/g, (c) => ICAO[c]))];
  return forms.some(f => f.includes(target));
}

export function createScanPreparers({ getDb, forensicsClient, phashIndex, documentReader, vectorClient, clock = Date.now }) {
  const db = () => getDb();

  async function listing(scan) {
    const row = data(await db().getById('listings', 'listing_id', scan.targetId));
    if (!row) return MISSING;
    const { title = '', category = '', price = '', currency = '', description = '' } = row;
    const content = `Title: ${title}\nCategory: ${category}\nPrice: ${price} ${currency}\nDescription: ${description}`.slice(0, MAX_LISTING_CHARS);
    let priceStats = { median: null, n: 0 };
    if (category) {
      const peers = await db().query('listings', "data->>'category' = ?", [String(category)], 500);
      const prices = peers
        .filter(r => (r.listing_id ?? data(r)?.listingId) !== scan.targetId)
        .map(data)
        .filter(d => d && d.category === category && d.listingId !== scan.targetId)
        .map(d => d.price)
        .filter(p => typeof p === 'number' && Number.isFinite(p) && p > 0);
      priceStats = { median: median(prices), n: prices.length };
    }
    return {
      content, contentType: 'text', sellerId: row.sellerId ?? scan.sellerId ?? null, caseContent: content,
      context: { listing: { price, category, title }, priceStats, cacheDiscriminator: `${priceStats.median}|${priceStats.n}` },
      summary: { category: str(category), price: num(price), priceStats }
    };
  }

  async function review(scan) {
    const checkId = scan.targetId;
    const row = data(await db().getById('review_checks', 'check_id', checkId));
    if (!row) return MISSING;
    const text = String(row.reviewText ?? '');
    const sellerId = row.sellerId ?? scan.sellerId ?? null;
    const reviewerAccount = row.reviewerAccount ?? null;
    const now = clock();
    const reviewerNetwork = { sellerReviewsLast24h: 0, reviewerReviewsForSeller: 0 };
    if (sellerId) {
      const peers = (await db().query('review_checks', "data->>'sellerId' = ?", [sellerId], 1000))
        .filter(r => r.check_id !== checkId)
        .map(data)
        .filter(d => d && d.sellerId === sellerId && (d.check_id ?? d.checkId) !== checkId);
      for (const d of peers) {
        const t = Date.parse(d.createdAt);
        if (Number.isFinite(t) && now - t <= DAY_MS && t <= now) reviewerNetwork.sellerReviewsLast24h++;
        if (reviewerAccount && d.reviewerAccount === reviewerAccount) reviewerNetwork.reviewerReviewsForSeller++;
      }
    }
    const summary = { reviewerNetwork, duplicates: 0 };
    let reviewDuplicates = [];
    if (text.trim()) {
      try {
        const hits = await vectorClient.search('review_texts', text, 10);
        reviewDuplicates = (Array.isArray(hits) ? hits : [])
          .filter(h => h && h.id !== checkId && h.metadata?.reviewerAccount !== reviewerAccount && Number(h.score) >= DUPLICATE_MIN_SCORE)
          .map(h => ({ checkId: h.id, reviewerAccount: h.metadata?.reviewerAccount ?? null, score: Number(h.score) }));
      } catch (err) {
        console.warn('[scan-preparers] review duplicate search failed:', String(err?.message || err).slice(0, 200));
        reviewDuplicates = [];
        summary.duplicatesUnavailable = true;
      }
    }
    summary.duplicates = reviewDuplicates.length;
    const dupIds = reviewDuplicates.map(d => d.checkId).sort();
    return {
      content: text, contentType: 'text', sellerId, caseContent: text,
      context: { review: { rating: row.rating }, reviewerNetwork, reviewDuplicates, cacheDiscriminator: sha16(JSON.stringify({ reviewerNetwork, dupIds })) },
      summary,
      afterCheck: text.trim()
        ? async () => { await vectorClient.ingest('review_texts', [{ id: checkId, text, metadata: { reviewerAccount, sellerId } }]); }
        : undefined
    };
  }

  /** The index stores the seller at indexing time; onboarding images are indexed under a
   *  TEMP- id and later relinked. Resolve each match's current owner from its seller_images
   *  row (first MAX_OWNER_LOOKUPS matches) and drop the seller's own images and unlinked
   *  TEMP- uploads, so neither counts as cross-seller reuse. */
  async function currentOwners(matches, sellerId) {
    const resolved = await Promise.all(matches.map(async (m, i) => {
      if (i >= MAX_OWNER_LOOKUPS) return m;
      const owner = data(await db().getById('seller_images', 'image_id', m.imageId))?.sellerId ?? m.sellerId;
      return owner === m.sellerId ? m : { ...m, sellerId: owner };
    }));
    return resolved.filter(m => !(m.sellerId != null && (m.sellerId === sellerId || String(m.sellerId).startsWith('TEMP-'))));
  }

  /** Shared image/document preparation. Throws MediaError on unusable bytes (non-retryable). */
  async function media(scan, kind) {
    const row = data(await db().getById('seller_images', 'image_id', scan.targetId));
    if (!row) return null;
    const parsed = parseMedia(row.imageData);
    const sellerId = row.sellerId ?? scan.sellerId ?? null;
    const summary = {};
    let forensics = null;
    try {
      forensics = await forensicsClient.analyze({ dataBase64: parsed.dataBase64, mimeType: parsed.mimeType });
    } catch (err) {
      if (!(err instanceof ForensicsUnavailableError)) throw err;
      summary.forensicsUnavailable = true;
    }
    const phash = forensics?.hashes?.phash;
    let phashMatches = [];
    if (phash) {
      try {
        const raw = (await phashIndex.findSimilar(phash, { excludeSellerId: sellerId })).filter(m => m.imageId !== scan.targetId);
        phashMatches = await currentOwners(raw, sellerId);
      } catch (err) {
        console.warn('[scan-preparers] pHash lookup failed:', String(err?.message || err).slice(0, 200));
        phashMatches = [];
        summary.phashUnavailable = true;
      }
    }
    const content = mediaDescriptor({ kind, sha256: parsed.sha256, mimeType: parsed.mimeType, bytes: parsed.bytes, sellerId, imageType: row.imageType });
    return {
      row, parsed, sellerId, forensics, phashMatches, summary, content,
      forensicSummary: buildForensicSummary(forensics, phashMatches),
      afterCheck: phash ? async () => { await phashIndex.add({ imageId: scan.targetId, sellerId, phash }); } : undefined
    };
  }

  function mediaPrepared(m, contentType, extraContext = {}) {
    return {
      content: m.content, contentType, sellerId: m.sellerId, caseContent: m.content,
      context: {
        media: [{ mimeType: m.parsed.mimeType, dataUrl: m.parsed.dataUrl }],
        forensics: m.forensics, phashMatches: m.phashMatches, forensicSummary: m.forensicSummary,
        ...extraContext,
        cacheDiscriminator: sha16(JSON.stringify(m.forensicSummary))
      },
      summary: { ...m.forensicSummary, ...m.summary },
      afterCheck: m.afterCheck
    };
  }

  async function image(scan) {
    const m = await media(scan, 'image');
    return m ? mediaPrepared(m, 'image') : MISSING;
  }

  async function readMrz(m) {
    if (!documentReader) return { mrz: { status: 'unavailable', reason: 'not_configured' } };
    let read;
    try {
      read = await documentReader.read({ dataUrl: m.parsed.dataUrl });
    } catch (err) {
      return { mrz: { status: 'unavailable', reason: typeof err?.reason === 'string' ? err.reason.slice(0, 40) : 'error' } };
    }
    const parsed = parseMrz(read?.mrzLines);
    if (!parsed) return { mrz: { status: 'absent' } };
    const seller = m.sellerId ? data(await db().getById('sellers', 'seller_id', m.sellerId)) : null;
    const declared = seller?.idVerification?.extractedData ?? seller?.extractedData ?? {};
    const { mismatches, expired } = crossCheck(parsed, declared);
    const all = [...mismatches];
    if (read.fullName && !printedNameContains(read.fullName, parsed.surname)) all.push('printed_vs_mrz:name');
    return { mrz: { status: 'parsed', format: parsed.format, valid: parsed.valid, repaired: parsed.repaired, ...(parsed.realigned ? { realigned: true } : {}), checks: parsed.checks, mismatches: all, expired } };
  }

  async function document(scan) {
    const m = await media(scan, 'document');
    if (!m) return MISSING;
    const { mrz } = await readMrz(m);
    m.forensicSummary.mrz = mrz.status === 'parsed'
      ? { status: mrz.status, valid: mrz.valid, repaired: mrz.repaired, ...(mrz.realigned ? { realigned: true } : {}), mismatches: mrz.mismatches, expired: mrz.expired }
      : { status: mrz.status, ...(mrz.reason ? { reason: mrz.reason } : {}) };
    return mediaPrepared(m, 'document', { document: { mrz } });
  }

  return { listing, image, document, review };
}
