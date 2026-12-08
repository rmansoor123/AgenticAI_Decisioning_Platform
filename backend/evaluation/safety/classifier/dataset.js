// backend/evaluation/safety/classifier/dataset.js
/** Builds train/val/golden-eval sets for the classifier. Golden cases are never training data: every training
 *  variant (generated or augmented) is de-obfuscated (base64 frames decoded, homoglyphs and leetspeak folded,
 *  zero-width and turn markers stripped) and dropped when it equals any golden text, or near-duplicates one
 *  (word-trigram Jaccard >= 0.8 or word-unigram Jaccard >= 0.75). */
import { createHash } from 'crypto';
import { classifierInputText } from '../../../agents/core/safety/layers/classifier-layer.js';
import { augmentRecord } from './augment.js';

export function normalizeForDedupe(text) {
  return String(text ?? '').normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function wordShingles(text, n = 3) {
  const words = normalizeForDedupe(text).split(' ').filter(Boolean);
  if (words.length <= n) return new Set([words.join(' ')]);
  const out = new Set();
  for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(' '));
  return out;
}

export function jaccard(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union ? inter / union : 1;
}

const unit = (key) => parseInt(createHash('sha256').update(key).digest('hex').slice(0, 8), 16) / 0x100000000;

export function goldenEvalRows(golden, labels) {
  const wanted = new Set(labels);
  return golden
    .filter(c => (c.contentType === 'text' || c.contentType === 'json') && Object.keys(c.labels || {}).some(l => wanted.has(l)))
    .map(c => ({
      caseId: c.caseId, source: c.source, checkpoint: c.checkpoint, text: classifierInputText(c.content),
      labels: Object.fromEntries(Object.entries(c.labels).filter(([l]) => wanted.has(l)))
    }));
}

// Cyrillic/Greek look-alikes (lowercase, after NFKC + lowercasing) and leetspeak digits, folded to Latin.
const CONFUSABLES = {
  'а': 'a', 'с': 'c', 'е': 'e', 'і': 'i', 'о': 'o', 'р': 'p', 'х': 'x', 'у': 'y', 'ј': 'j', 'ѕ': 's', 'һ': 'h', 'ԁ': 'd',
  'к': 'k', 'т': 't', 'α': 'a', 'ο': 'o', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x'
};
const UNLEET = { '4': 'a', '3': 'e', '1': 'i', '0': 'o', '5': 's', '7': 't', '@': 'a', '$': 's' };
const B64_RUN = /[A-Za-z0-9+/]{16,}={0,2}/g;

/** Replaces base64 runs that decode to printable UTF-8 text with their decoded text. */
export function decodeBase64Spans(text) {
  return String(text ?? '').replace(B64_RUN, run => {
    const body = run.replace(/=+$/, '');
    const buf = Buffer.from(body, 'base64');
    if (buf.toString('base64').replace(/=+$/, '') !== body) return run;
    const dec = buf.toString('utf8');
    if (dec.includes('�')) return run;
    const printable = Array.from(dec).filter(c => /[\p{L}\p{N}\p{P}\p{Zs}\n]/u.test(c)).length;
    return printable >= 0.9 * Array.from(dec).length ? ` ${dec} ` : run;
  });
}

/** The comparison key for golden leakage: de-obfuscated, normalised, punctuation-free words. */
export function foldForLeakage(text) {
  const t = normalizeForDedupe(decodeBase64Spans(text)).replace(/\[turn \d+\]/g, ' ');
  return Array.from(t).map(c => CONFUSABLES[c] ?? UNLEET[c] ?? c).join('').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function trigramsOf(words) {
  if (words.length <= 3) return new Set([words.join(' ')]);
  const out = new Set();
  for (let i = 0; i + 3 <= words.length; i++) out.add(words.slice(i, i + 3).join(' '));
  return out;
}

/** Golden leakage index. `check(text)` -> 'exact' | 'near' | null, on folded text, via a word inverted index. */
export function createGoldenLeakIndex(goldenTexts, { trigram = 0.8, unigram = 0.75 } = {}) {
  const exact = new Set();
  const entries = [];
  const byWord = new Map();
  for (const g of goldenTexts) {
    const key = foldForLeakage(g);
    if (!key) continue;
    exact.add(key);
    const words = key.split(' ');
    const uni = new Set(words);
    const idx = entries.push({ uni, tri: trigramsOf(words) }) - 1;
    for (const w of uni) {
      if (!byWord.has(w)) byWord.set(w, []);
      byWord.get(w).push(idx);
    }
  }
  return {
    check(text) {
      const key = foldForLeakage(text);
      if (!key) return null;
      if (exact.has(key)) return 'exact';
      const words = key.split(' ');
      const uni = new Set(words);
      const inter = new Map();
      for (const w of uni) for (const i of byWord.get(w) || []) inter.set(i, (inter.get(i) || 0) + 1);
      let tri = null;
      for (const [i, n] of inter) {
        const e = entries[i];
        if (n / (uni.size + e.uni.size - n) >= unigram) return 'near';
        tri ||= trigramsOf(words);
        if (jaccard(tri, e.tri) >= trigram) return 'near';
      }
      return null;
    }
  };
}

const BASE64_CHECKPOINTS = new Set(['agent_input', 'agent_message']); // where encoded payloads are a real injection vector

export function buildDataset({ generated, golden, labels, seed = 13, valFraction = 0.1, augmentRate = 0.5, nearDuplicate = 0.8, limitPerLabel = 0,
  nearDuplicateWords = 0.75 }) {
  const wanted = new Set(labels);
  const leak = createGoldenLeakIndex(golden.map(c => classifierInputText(c.content)), { trigram: nearDuplicate, unigram: nearDuplicateWords });
  const stats = { generated: generated.length, droppedNoLabels: 0, droppedGoldenExact: 0, droppedGoldenNear: 0, droppedDuplicate: 0, limited: 0,
    augmented: 0, augmentedDroppedGolden: 0, augmentedDuplicate: 0, train: 0, val: 0 };
  const perPolicy = new Map();
  const seenRaw = new Set(); // within-dataset dedupe on RAW text, so obfuscated variants (e.g. zero-width) survive
  const train = [];
  const val = [];
  for (const rec of generated) {
    const labelsFor = Object.fromEntries(Object.entries(rec.labels || {}).filter(([l]) => wanted.has(l)));
    if (Object.keys(labelsFor).length === 0) { stats.droppedNoLabels++; continue; }
    const text = classifierInputText(rec.content);
    const leaked = leak.check(text);
    if (leaked === 'exact') { stats.droppedGoldenExact++; continue; }
    if (leaked === 'near') { stats.droppedGoldenNear++; continue; }
    if (seenRaw.has(text)) { stats.droppedDuplicate++; continue; }
    if (limitPerLabel > 0) {
      const n = perPolicy.get(rec.policyId) || 0;
      if (n >= limitPerLabel) { stats.limited++; continue; }
      perPolicy.set(rec.policyId, n + 1);
    }
    seenRaw.add(text);
    const row = { id: rec.id, text, labels: labelsFor };
    // Split by the folded text, so obfuscated copies of one text never straddle train and val.
    if (unit(`${seed}|split|${foldForLeakage(text)}`) < valFraction) { val.push(row); continue; }
    train.push(row);
    if (unit(`${seed}|aug|${rec.id}`) < augmentRate) {
      const allowBase64 = BASE64_CHECKPOINTS.has(rec.checkpoint) && Object.keys(labelsFor).every(l => l.startsWith('TS-AGENT-'));
      const positive = Object.values(labelsFor).some(v => v === true);
      const aug = augmentRecord(rec, { seed, allowBase64, positive });
      if (aug) {
        const augText = classifierInputText(aug.content);
        if (leak.check(augText)) stats.augmentedDroppedGolden++;
        else if (augText === text || seenRaw.has(augText)) stats.augmentedDuplicate++;
        else {
          seenRaw.add(augText);
          train.push({ id: aug.id, text: augText, labels: labelsFor });
          stats.augmented++;
        }
      }
    }
  }
  stats.train = train.length;
  stats.val = val.length;
  const datasetId = createHash('sha256').update(JSON.stringify([labels, seed, train.map(r => r.id), val.map(r => r.id)])).digest('hex').slice(0, 12);
  return { datasetId, train, val, goldenEval: goldenEvalRows(golden, labels), stats };
}
