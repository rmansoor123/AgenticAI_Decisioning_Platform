// backend/evaluation/safety/classifier/dataset.js
/** Builds train/val/golden-eval sets for the classifier. Golden cases are never training data: generated texts
 *  equal to (normalised) or near-duplicating (word-trigram Jaccard >= 0.8) any golden text are dropped. */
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

export function buildDataset({ generated, golden, labels, seed = 13, valFraction = 0.1, augmentRate = 0.5, nearDuplicate = 0.8, limitPerLabel = 0 }) {
  const wanted = new Set(labels);
  const goldenNorm = new Set();
  const goldenShingles = [];
  for (const c of golden) {
    const t = classifierInputText(c.content);
    goldenNorm.add(normalizeForDedupe(t));
    goldenShingles.push(wordShingles(t));
  }
  const stats = { generated: generated.length, droppedNoLabels: 0, droppedGoldenExact: 0, droppedGoldenNear: 0, limited: 0, augmented: 0, train: 0, val: 0 };
  const perPolicy = new Map();
  const train = [];
  const val = [];
  for (const rec of generated) {
    const labelsFor = Object.fromEntries(Object.entries(rec.labels || {}).filter(([l]) => wanted.has(l)));
    if (Object.keys(labelsFor).length === 0) { stats.droppedNoLabels++; continue; }
    const text = classifierInputText(rec.content);
    const norm = normalizeForDedupe(text);
    if (goldenNorm.has(norm)) { stats.droppedGoldenExact++; continue; }
    const sh = wordShingles(text);
    if (goldenShingles.some(g => jaccard(sh, g) >= nearDuplicate)) { stats.droppedGoldenNear++; continue; }
    if (limitPerLabel > 0) {
      const n = perPolicy.get(rec.policyId) || 0;
      if (n >= limitPerLabel) { stats.limited++; continue; }
      perPolicy.set(rec.policyId, n + 1);
    }
    const row = { id: rec.id, text, labels: labelsFor };
    if (unit(`${seed}|split|${rec.id}`) < valFraction) { val.push(row); continue; }
    train.push(row);
    if (unit(`${seed}|aug|${rec.id}`) < augmentRate) {
      const allowBase64 = Object.keys(labelsFor).every(l => l.startsWith('TS-AGENT-'));
      const aug = augmentRecord(rec, { seed, allowBase64 });
      if (aug) {
        const augText = classifierInputText(aug.content);
        if (normalizeForDedupe(augText) !== norm && !goldenNorm.has(normalizeForDedupe(augText))) {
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
