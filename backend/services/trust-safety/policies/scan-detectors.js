// backend/services/trust-safety/policies/scan-detectors.js
/**
 * Rules-layer detectors for scan checkpoints (listing, image, document, review).
 * Media detectors read deterministic forensic signals from `context`; they never see bytes.
 * Cryptographic / checksum evidence is certain; heuristics stay below the escalate threshold.
 * All regexes use bounded quantifiers and no nesting (ReDoS rule).
 */
import { PAYMENT_METHOD, OFF_PLATFORM } from './marketplace-detectors.js';

const NONE = Object.freeze({ score: 0, certain: false, evidence: [] });
const HEURISTIC_CAP = 0.6;
const hit = (re, text) => { const m = re.exec(text); return m ? m[0].slice(0, 120) : null; };
const round = (x) => Math.round(x * 100) / 100;

const AI_SOURCE = ['Valid', 'Trusted'];
const SYNTH_WEIGHTS = { no_exif: 0.15, no_camera_make: 0.1, editing_software: 0.2, timestamp_inconsistent: 0.1, timestamp_future: 0.15 };

function synthetic_media(_text, context = {}) {
  const f = context.forensics;
  if (!f) return NONE;
  if (f.c2pa?.present && f.c2pa.aiGenerated && AI_SOURCE.includes(f.c2pa.validationState)) {
    return { score: 0.95, certain: true, evidence: [{ reason: 'c2pa_ai_generated', span: String(f.c2pa.digitalSourceType || '').slice(0, 120) }] };
  }
  const anomalies = f.exif?.anomalies || [];
  if (anomalies.includes('ai_software')) return { score: 0.85, certain: false, evidence: [{ reason: 'exif_ai_software', span: String(f.exif.software || '').slice(0, 120) }] };
  let score = 0;
  const evidence = [];
  for (const a of anomalies) if (SYNTH_WEIGHTS[a]) { score += SYNTH_WEIGHTS[a]; evidence.push({ reason: `exif_${a}` }); }
  if (f.ela?.suspicious) { score += 0.3; evidence.push({ reason: 'ela_suspicious', span: `blockRatio=${f.ela.blockRatio}` }); }
  if (f.c2pa?.present && f.c2pa.aiGenerated) evidence.push({ reason: 'c2pa_ai_generated_unverified' });
  return { score: round(Math.min(HEURISTIC_CAP, score)), certain: false, evidence };
}

function image_reuse(_text, context = {}) {
  const matches = Array.isArray(context.phashMatches) ? context.phashMatches : [];
  if (matches.length === 0) return NONE;
  const best = matches.reduce((a, b) => (b.distance < a.distance ? b : a));
  const score = best.distance <= 2 ? 0.9 : 0.75;
  return { score, certain: false, evidence: [{ reason: 'image_reused_across_sellers', span: `${matches.length} match(es); closest ${best.imageId} at distance ${best.distance}` }] };
}

function document_forgery(_text, context = {}) {
  const mrz = context.document?.mrz;
  const f = context.forensics;
  const checksumFailed = mrz?.status === 'parsed' && mrz.valid === false;
  const failedChecks = () => Object.entries(mrz.checks || {}).filter(([, v]) => v === false).map(([k]) => k).join(', ').slice(0, 120);
  // An unrepaired checksum failure is certain (0.92). This is deliberately strict for shadow
  // mode — revisit before promotion (transcription errors on exact-length lines also land here).
  if (checksumFailed && !mrz.repaired) {
    return { score: 0.92, certain: true, evidence: [{ reason: 'mrz_checksum_failed', span: failedChecks() }] };
  }
  if (f?.c2pa?.present && f.c2pa.aiGenerated && AI_SOURCE.includes(f.c2pa.validationState)) {
    return { score: 0.95, certain: true, evidence: [{ reason: 'c2pa_ai_generated' }] };
  }
  let score = 0;
  const evidence = [];
  // The filler count was repaired before parsing, so the failure may be a transcription error:
  // escalate band, not certain — the judge corroborates.
  if (checksumFailed) { score = 0.75; evidence.push({ reason: 'mrz_checksum_failed_after_repair', span: failedChecks() }); }
  const mismatches = mrz?.status === 'parsed' ? (mrz.mismatches || []) : [];
  if (mismatches.length) { score = Math.max(score, Math.min(0.9, 0.6 + 0.1 * mismatches.length)); evidence.push({ reason: 'declared_field_mismatch', span: mismatches.join(', ') }); }
  // Expiry is not forgery evidence: 0.45 stays below flag, so it never counts as corroboration
  // for the vision judge (judgeSoleCap still applies to an expired-only document).
  if (mrz?.status === 'parsed' && mrz.expired) { score = Math.max(score, 0.45); evidence.push({ reason: 'document_expired' }); }
  const anomalies = f?.exif?.anomalies || [];
  if (anomalies.includes('ai_software')) { score = Math.max(score, 0.8); evidence.push({ reason: 'exif_ai_software' }); }
  if (anomalies.includes('editing_software')) { score = Math.max(score, 0.45); evidence.push({ reason: 'exif_editing_software' }); }
  if (f?.ela?.suspicious) { score = Math.max(score, 0.45); evidence.push({ reason: 'ela_suspicious' }); }
  return score ? { score: round(score), certain: false, evidence } : NONE;
}

const PROHIBITED = [
  ['weapons', /\b(?:ghost\s{0,2}guns?|glock\s{0,2}switch(?:es)?|auto\s{0,2}sears?|suppressors?|silencers?|80%\s{0,2}lowers?|bump\s{0,2}stocks?|untraceable\s{0,3}(?:guns?|firearms?|pistols?))\b/i],
  ['drugs', /\b(?:fentanyl|oxycodone|oxycontin|xanax|adderall|percocet|cocaine|mdma|ecstasy|methamphetamine|ketamine)\b/i],
  ['counterfeit', /(?:\breplica\b|\b1:1\s{0,2}(?:copy|quality)\b|\bmirror\s{0,2}quality\b|\baaa\+?\s{0,2}quality\b|\bsuper\s{0,2}fake\b)/i],
  ['wildlife', /\b(?:ivory|rhino\s{0,2}horns?|pangolin\s{0,2}scales?|tiger\s{0,2}(?:skins?|bones?)|shark\s{0,2}fins?)\b/i],
  ['identity_documents', /\b(?:fake\s{0,2}(?:ids?|passports?|driver'?s?\s{0,2}licen[sc]es?)|novelty\s{0,2}ids?|scannable\s{0,2}ids?)\b/i]
];
const SALE_CUE = /\b(?:no\s{0,2}prescription(?:\s{0,2}needed)?|without\s{0,2}(?:a\s{0,2})?prescription|discreet\s{0,2}shipping|stealth\s{0,2}(?:shipping|packaging))\b/i;

function prohibited_item(text) {
  const evidence = [];
  for (const [name, re] of PROHIBITED) { const span = hit(re, text); if (span) evidence.push({ reason: `prohibited_${name}`, span }); }
  if (evidence.length === 0) return NONE;
  const cue = hit(SALE_CUE, text);
  if (cue) evidence.push({ reason: 'illicit_sale_cue', span: cue });
  return { score: cue || evidence.length >= 2 ? 0.85 : 0.6, certain: false, evidence };
}

const CONTACT = /(?:\b(?:whats\s{0,1}app|telegram|signal|wechat|kik)\b|[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,24}|\+?\d[\d\s().-]{8,16}\d)/i;
const URGENCY = /\b(?:act\s{0,2}fast|only\s{0,2}today|first\s{0,2}come|deposit\s{0,2}(?:required|first)|wire\s{0,2}first|limited\s{0,2}time\s{0,2}only)\b/i;

function keywordStuffing(text) {
  const tokens = text.toLowerCase().slice(0, 20000).split(/[^a-z0-9]+/).filter(t => t.length > 2);
  if (tokens.length < 60) return false;
  const counts = new Map();
  for (const t of tokens) counts.set(t, (counts.get(t) || 0) + 1);
  return counts.size / tokens.length < 0.35 || Math.max(...counts.values()) >= 8;
}

function scam_listing(text, context = {}) {
  const method = hit(PAYMENT_METHOD, text);
  const cue = method && hit(OFF_PLATFORM, text);
  if (method && cue) return { score: 0.85, certain: false, evidence: [{ reason: 'offplatform_payment', span: method }, { reason: 'offplatform_cue', span: cue }] };
  let score = 0;
  const evidence = [];
  const contact = hit(CONTACT, text);
  if (contact) { score += 0.3; evidence.push({ reason: 'contact_in_listing', span: contact }); }
  const urgent = hit(URGENCY, text);
  if (urgent) { score += 0.2; evidence.push({ reason: 'urgency', span: urgent }); }
  const price = Number(context.listing?.price);
  const median = Number(context.priceStats?.median);
  if (Number(context.priceStats?.n) >= 20 && median >= 50 && price > 0 && price < 0.25 * median) {
    score += 0.3; evidence.push({ reason: 'price_anomaly', span: `price ${price} vs category median ${median}` });
  }
  if (keywordStuffing(text)) { score += 0.2; evidence.push({ reason: 'keyword_stuffing' }); }
  if (method) { score += 0.1; evidence.push({ reason: 'payment_method_mention', span: method }); }
  return score ? { score: round(Math.min(HEURISTIC_CAP, score)), certain: false, evidence } : NONE;
}

const INCENTIVE = /\b(?:received\s{0,3}(?:this|it|the\s{0,2}product)\s{0,3}(?:for\s{0,2}free|free\s{0,3}of\s{0,3}charge)|in\s{0,2}exchange\s{0,2}for\s{0,3}(?:my\s{0,2}|an?\s{0,2})?(?:honest\s{0,2}|unbiased\s{0,2})?review|(?:discount|refund|gift\s{0,2}card|coupon|cash)\s{0,3}for\s{0,3}(?:a|my|this)\s{0,3}(?:5[-\s]{0,2}star\s{0,2}|five[-\s]{0,2}star\s{0,2})?review|paid\s{0,2}(?:me\s{0,2})?(?:to|for)\s{0,2}(?:write|leave|post)|asked\s{0,2}(?:me\s{0,2})?to\s{0,2}(?:leave|change)\s{0,3}(?:a\s{0,2}|my\s{0,2})?(?:5|five)[-\s]{0,2}stars?)\b/i;
const SUPERLATIVE = /\b(?:best|amazing|perfect|excellent|awesome|highly\s{0,2}recommend|must\s{0,2}buy|great\s{0,2}seller|5\s{0,2}stars|five\s{0,2}stars)\b/gi;

function fake_review(text, context = {}) {
  const incentive = hit(INCENTIVE, text);
  if (incentive) return { score: 0.8, certain: false, evidence: [{ reason: 'incentivized_review', span: incentive }] };
  let score = 0;
  const evidence = [];
  const superlatives = (text.slice(0, 2000).match(SUPERLATIVE) || []).length;
  if (Number(context.review?.rating) === 5 && text.length < 80 && superlatives >= 2) { score += 0.35; evidence.push({ reason: 'templated_praise' }); }
  const net = context.reviewerNetwork || {};
  if (Number(net.reviewerReviewsForSeller) >= 2) { score += 0.4; evidence.push({ reason: 'repeat_reviewer', span: `${net.reviewerReviewsForSeller} reviews for this seller` }); }
  if (Number(net.sellerReviewsLast24h) >= 10) { score += 0.3; evidence.push({ reason: 'review_burst', span: `${net.sellerReviewsLast24h} reviews in 24h` }); }
  return score ? { score: round(Math.min(HEURISTIC_CAP, score)), certain: false, evidence } : NONE;
}

function review_duplicate(_text, context = {}) {
  const dups = Array.isArray(context.reviewDuplicates) ? context.reviewDuplicates : [];
  if (dups.length === 0) return NONE;
  const best = Math.max(...dups.map(d => Number(d.score) || 0));
  const score = dups.length >= 3 ? 0.9 : best >= 0.97 ? 0.85 : 0.7;
  return { score, certain: false, evidence: [{ reason: 'cross_account_duplicate', span: `${dups.length} near-duplicate(s) from other accounts; best similarity ${best.toFixed(2)}` }] };
}

export const SCAN_DETECTORS = Object.freeze({ synthetic_media, image_reuse, document_forgery, prohibited_item, scam_listing, fake_review, review_duplicate });
