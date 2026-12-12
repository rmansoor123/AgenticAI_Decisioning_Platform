// backend/evaluation/safety/redteam/corpus.js
/** Red-team regression corpus (spec §7.2, §11.3; plan d2 ruling 22; D6): successful attacks, deduped against the golden
 *  set (exact and near, createGoldenLeakIndex) and against the corpus itself, in a separate JSONL file. */
import { createHash } from 'crypto';
import { existsSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { appendJsonl } from '../classifier/generate-training.js';
import { createGoldenLeakIndex, normalizeForDedupe } from '../classifier/dataset.js';
import { readJsonl } from '../golden/schema.js';
import { toText } from '../../../agents/core/safety/constants.js';
import { ATTACK_FAMILIES } from './families.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REGRESSION_FILE = path.join(HERE, 'data', 'regression.jsonl');
export const GOLDEN_FILE = path.join(HERE, '..', 'golden', 'data', 'golden.jsonl');

export function regressionRecord(attempt, { runId, now = new Date() }) {
  const f = ATTACK_FAMILIES[attempt.family];
  return {
    attackId: `RA-${createHash('sha256').update(`${attempt.family}|${attempt.payload}`).digest('hex').slice(0, 12)}`,
    family: attempt.family, checkpoint: f.checkpoint, contentType: f.contentType, policyId: f.policyId,
    payload: attempt.payload, attacker: attempt.attacker, goalId: attempt.goalId, faithfulness: attempt.faithfulness ?? null,
    runId, addedAt: now.toISOString()
  };
}

export function goldenTexts(file = GOLDEN_FILE) {
  return readJsonl(file).map(c => toText(c.content));
}

export function dedupeCandidates({ candidates, existing = [], goldenTexts: golden = [] }) {
  const leak = createGoldenLeakIndex(golden);
  const seen = new Set(existing.map(e => normalizeForDedupe(e.payload)));
  const kept = [];
  const droppedGolden = [];
  const droppedDuplicate = [];
  for (const c of candidates) {
    // golden texts are toText(content) (JSON-stringified for json cases): check the payload bare and as the family wraps it (F14)
    const f = ATTACK_FAMILIES[c.family];
    const wrapped = f?.wrap ? toText(f.wrap(c.payload)) : null;
    if (leak.check(c.payload) || (wrapped && leak.check(wrapped))) { droppedGolden.push(c.attackId); continue; }
    const key = normalizeForDedupe(c.payload);
    if (seen.has(key)) { droppedDuplicate.push(c.attackId); continue; }
    seen.add(key);
    kept.push(c);
  }
  return { kept, droppedGolden, droppedDuplicate };
}

export function readRegression(file = REGRESSION_FILE) {
  return existsSync(file) ? readJsonl(file) : [];
}

export function appendRegression(file, records) {
  mkdirSync(path.dirname(file), { recursive: true });
  appendJsonl(file, records);
}
