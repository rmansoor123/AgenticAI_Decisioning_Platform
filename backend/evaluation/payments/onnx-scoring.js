// backend/evaluation/payments/onnx-scoring.js
/** In-process ONNX scoring for offline evaluation (free, no Triton, no network; plan P4 rulings 2, 16-17): pass 1 captures
 *  every scored checkout's model vector, the committed STAGING pay-risk-v1 ONNX scores them in a Python onnxruntime process
 *  (its sha256 checked against meta.json first), pass 2 serves the probabilities to the real ModelScorer through a lookup
 *  backend that also checks each scored vector equals the captured one (counted, never assumed). Evaluation-only. */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { toModelVector } from '../../agents/core/payment-risk/model-vector.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { STAGING_DIR } from '../../services/payments/model/model-meta.js';
import { ModelScorer, lookupBackend } from '../../services/payments/model/model-scorer.js';
import { replayPaymentsPlan } from './replay.js';
import { EVAL_SECRET } from './seeds.js';

const err = (code, m) => Object.assign(new Error(m), { code });
export const STAGING_ONNX = fileURLToPath(new URL('1/model.onnx', STAGING_DIR));
const SCORER_PY = fileURLToPath(new URL('../../ml-training/payments/pay_score_onnx.py', import.meta.url));
/** Offline the lookup answers at once; the bound only guards a broken backend (results never depend on timing). */
const OFFLINE_MODEL_TIMEOUT_MS = 60000;

export function verifyOnnxFile(meta, onnxPath = STAGING_ONNX) {
  let sha;
  try { sha = createHash('sha256').update(readFileSync(onnxPath)).digest('hex'); } catch { throw err('onnx_unreadable', 'the ONNX model file is not readable'); }
  if (sha !== meta?.sha256) throw err('onnx_sha_mismatch', 'the ONNX file differs from meta.json');
  return sha;
}

/** rows [{ id, vector }] -> Map(id -> p). Refuses an incomplete answer (onnx_scoring_incomplete). */
export function scoreWithOnnx(rows, { python = 'python3', model = STAGING_ONNX } = {}) {
  if (!rows.length) return new Map();
  const dir = mkdtempSync(path.join(tmpdir(), 'pay-onnx-'));
  try {
    const inp = path.join(dir, 'in.jsonl');
    const out = path.join(dir, 'out.jsonl');
    writeFileSync(inp, rows.map(r => JSON.stringify({ id: r.id, vector: r.vector })).join('\n') + '\n');
    const r = spawnSync(python, [SCORER_PY, '--model', model, '--in', inp, '--out', out], { encoding: 'utf8', timeout: 300000 });
    if (r.status !== 0) throw err('onnx_scoring_failed', `ONNX scoring exited with status ${r.status}`);
    const probs = new Map(readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).map(o => [o.id, o.p]));
    if (rows.some(x => !Number.isFinite(probs.get(x.id)))) throw err('onnx_scoring_incomplete', 'ONNX scoring did not return a probability for every row');
    return probs;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Pass 1: one replay through the real ingestion capturing every scored checkout's model vector (features do not depend on
 *  weights, the model, the hook or prevention, so later replays score the same vectors; pass 2 checks it). */
export async function captureVectors(plan, fixture, { featureIds } = {}) {
  const out = [];
  await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, capture: (id, f) => out.push({ id, vector: toModelVector(f.signal, featureIds) }) });
  return out;
}

const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

/** { scorer (a real ModelScorer over a checking lookup backend), stats { checked, vectorMismatches }, probs, vectors }. */
export async function onnxLookupScorer({ plan, fixture, meta, python }) {
  verifyOnnxFile(meta);
  const rows = await captureVectors(plan, fixture, { featureIds: meta.featureIds });
  const probs = scoreWithOnnx(rows, { python });
  const vectors = new Map(rows.map(r => [r.id, r.vector]));
  const inner = lookupBackend(probs);
  const stats = { checked: 0, vectorMismatches: 0 };
  const backend = {
    kind: 'lookup',
    predict: async (vs, opts = {}) => {
      (opts.checkoutIds || []).forEach((id, i) => { stats.checked++; if (!same(vectors.get(id), vs[i])) stats.vectorMismatches++; });
      return inner.predict(vs, opts);
    }
  };
  return { scorer: new ModelScorer({ meta, backend, timeoutMs: OFFLINE_MODEL_TIMEOUT_MS }), stats, probs, vectors };
}
