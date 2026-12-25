// backend/evaluation/kya/kya-onnx.js — kya-risk-v1 for the offline evaluation (plan K3 Task 7): the committed ONNX file (STAGING_DIR), run by
// the trainer's own helper (ml-training/kya/kya_score_onnx.py, Python's onnxruntime) in a process of its own. No server, no network. The probability
// is turned into a score by the live scorer's function, so trainer, live path and evaluation agree on every number.
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { STAGING_DIR, loadModelMeta, verifyModelFile } from '../../services/kya/model/model-meta.js';
import { loadRuleConfigs } from './farm-dev.js';

const SCORER_PY = fileURLToPath(new URL('../../ml-training/kya/kya_score_onnx.py', import.meta.url));
const TIMEOUT_MS = 300000;
const fault = (code) => Object.assign(new Error(code), { code });

/** The meta of the staged model. Throws when there is none (model_meta_missing), or its file is another one (model_sha_mismatch). */
export function openStagedModel(dir = STAGING_DIR) {
  const meta = loadModelMeta(dir, loadRuleConfigs().behaviour);
  verifyModelFile(meta, dir);
  return meta;
}

/** rows [{ id, vector }] -> Map(id -> probability), one for every row or it throws. */
export function scoreVectors(rows, { dir = STAGING_DIR, python = 'python3' } = {}) {
  if (!rows.length) return new Map();
  const work = mkdtempSync(path.join(tmpdir(), 'kya-onnx-'));
  try {
    const [input, output] = ['in.jsonl', 'out.jsonl'].map(f => path.join(work, f));
    writeFileSync(input, rows.map(({ id, vector }) => `${JSON.stringify({ id, vector })}\n`).join(''));
    const r = spawnSync(python, [SCORER_PY, '--model', fileURLToPath(new URL('1/model.onnx', dir)), '--in', input, '--out', output], { encoding: 'utf8', timeout: TIMEOUT_MS, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    if (r.status !== 0) throw fault('onnx_scoring_failed');
    const found = new Map(readFileSync(output, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(({ id, p }) => [id, p]));
    if (!rows.every(({ id }) => found.get(id) >= 0 && found.get(id) <= 1)) throw fault('onnx_scoring_incomplete');
    return found;
  } finally { rmSync(work, { recursive: true, force: true }); }
}
