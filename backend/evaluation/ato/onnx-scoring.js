// backend/evaluation/ato/onnx-scoring.js
/** In-process ONNX scoring for offline evaluation (free, no Triton, no network): pass 1 captures every scored event's model
 *  vector, the committed ato-risk-v1 ONNX scores them in a Python onnxruntime process, pass 2 serves the probabilities
 *  to the real ModelScorer (lookupBackend). Shared by the benchmark and the prevention-eval CLI (--model onnx). */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { toModelVector } from '../../agents/core/account-security/model-vector.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { lookupBackend } from '../../services/ato/model/model-scorer.js';
import { replayPlan, REPLAY_BANDS } from './replay.js';

const err = (code, message) => Object.assign(new Error(message), { code });
export const ONNX_PATH = fileURLToPath(new URL('../../ml-training/model-repository/ato-risk-v1/1/model.onnx', import.meta.url));
const SCORER_PY = fileURLToPath(new URL('../../ml-training/ato/ato_score_onnx.py', import.meta.url));
/** Final fix minor 4: the ONNX file scored in process must be the one meta.json describes. Returns its sha256; throws
 *  onnx_unreadable / onnx_sha_mismatch. Shared by the benchmark and the prevention-eval CLI (--model onnx). */
export function verifyOnnxFile(meta, onnxPath = ONNX_PATH) {
  let sha;
  try { sha = createHash('sha256').update(readFileSync(onnxPath)).digest('hex'); } catch { throw err('onnx_unreadable', 'the ONNX model file is not readable'); }
  if (sha !== meta?.sha256) throw err('onnx_sha_mismatch', `the ONNX file's sha256 ${sha.slice(0, 12)} differs from meta.json (${String(meta?.sha256).slice(0, 12)})`);
  return sha;
}

export function scoreWithOnnx(rowsIn, { python = 'python3', model = ONNX_PATH } = {}) {
  if (!rowsIn.length) return new Map();
  const dir = mkdtempSync(path.join(tmpdir(), 'ato-onnx-'));
  try {
    const inp = path.join(dir, 'in.jsonl');
    const out = path.join(dir, 'out.jsonl');
    writeFileSync(inp, rowsIn.map(r => JSON.stringify({ id: r.id, vector: r.vector })).join('\n') + '\n');
    const r = spawnSync(python, [SCORER_PY, '--model', model, '--in', inp, '--out', out], { encoding: 'utf8', timeout: 300000 });
    if (r.status !== 0) throw err('onnx_scoring_failed', `ONNX scoring exited with status ${r.status}`);
    const probs = new Map(readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).map(o => [o.id, o.p]));
    if (rowsIn.some(x => !Number.isFinite(probs.get(x.id)))) throw err('onnx_scoring_incomplete', 'ONNX scoring did not return a probability for every row');
    return probs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Pass 1: every scored event's model vector (features never depend on the model, so pass 2 sees the same events). */
export async function captureVectors(plan, { featureIds } = {}) {
  const out = [];
  await replayPlan({ plan, weights: ATO_WEIGHTS, bands: REPLAY_BANDS, capture: (id, f) => out.push({ id, vector: toModelVector(f.signal, featureIds) }) });
  return out;
}

const sameVector = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

/** Pass 2's model backend: the precomputed probabilities by event id (lookupBackend), plus a check that the vector the
 *  model step scores is the one captured in pass 1 (preflight D-m1: counted, never silently assumed). */
export function benchmarkLookupBackend(probByEventId, vectorByEventId) {
  const inner = lookupBackend(probByEventId);
  const stats = { checked: 0, mismatches: 0 };
  return {
    kind: 'lookup', stats,
    predict: async (vectors, opts = {}) => {
      (opts.eventIds || []).forEach((id, i) => { stats.checked++; if (!sameVector(vectorByEventId.get(id), vectors[i])) stats.mismatches++; });
      return inner.predict(vectors, opts);
    }
  };
}

