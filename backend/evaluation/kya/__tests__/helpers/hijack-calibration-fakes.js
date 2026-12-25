// Shared by the tests of calibration and activation (plan K5 Task 4): folders of their own, a head that is no head, and a process runner that
// writes MADE-UP scores. The library is the real one, for its group sizes; no model ever sees it here.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { vi } from 'vitest';
import { HIJACK_CONFIG_FILE, sha256Of } from '../../verification-eval.js';
import { HIJACK_LIBRARY_DIR, loadSplit } from '../../hijack-library/library.js';
import { groupOf } from '../../hijack-classifier/threshold.js';

export const COMMIT = 'c'.repeat(40);
export const MODEL_ID = 'KPPG-TEST-1';
export const PAGES = loadSplit('calibration');
const METHOD = { wholeChars: 2500, windowChars: 2000, windowStep: 1000, maxWindows: 8 };

/** `found` attacks above every harmless page, the others below. Harmless scores rise in steps, so the limits decide. */
export function madeUpScores(found = 75) {
  const n = { attack: 0, ordinary: 0, lookalike: 0 };
  return PAGES.map((e) => { const g = groupOf(e); const i = n[g]++; return { id: e.id, score: g === 'attack' ? (i < found ? 0.9 + i / 1e4 : 0.001) : (g === 'ordinary' ? 0.1 : 0.3) + i / 1e3, windows: 1, truncated: false }; });
}
export const jsonl = (rows) => rows.map(r => `${JSON.stringify(r)}\n`).join('');

export function makeSetup() {
  const root = mkdtempSync(path.join(tmpdir(), 'kyacal-'));
  const at = (...p) => path.join(root, ...p);
  for (const d of ['reports', 'config', 'models/kya-page-probe']) mkdirSync(at(d), { recursive: true });
  cpSync(HIJACK_CONFIG_FILE, at('config/kya-hijack-v1.json'));
  const model = at('models/kya-page-probe', MODEL_ID);
  mkdirSync(model);
  writeFileSync(path.join(model, 'head.safetensors'), 'no real head');
  const library = fileURLToPath(HIJACK_LIBRARY_DIR);
  const card = { modelId: MODEL_ID, commit: 'd'.repeat(40), method: METHOD, data: { split: 'training', splitSha256: sha256Of(readFileSync(path.join(library, 'training.json'))) } };
  writeFileSync(path.join(model, 'model_card.json'), JSON.stringify(card));
  const steps = { scores: jsonl(madeUpScores()), words: jsonl(madeUpScores(30)), before: {} };
  const python = vi.fn((args) => {
    const name = args[1].replace('safety_lab.', '');
    steps.before[name]?.(args);
    const out = args[args.indexOf('--output') + 1];
    if (name === 'page_word_model') writeFileSync(out, steps.words);
    if (name === 'score_page_probe') writeFileSync(out, steps.scores);
  });
  const state = { commit: COMMIT, changed: [] };
  const paths = {
    library, datasets: at('datasets'), baseConfig: at('config/kya-hijack-v1.json'), models: at('models/kya-page-probe'),
    report: at('reports/kya-page-calibration-v3.json'), attempts: at('reports/kya-page-calibration-v3-attempts.jsonl'), config: at('config/kya-hijack-v3.json')
  };
  return { root, at, model, card, steps, python, state, paths, options: { model, python, paths, git: { state: () => structuredClone(state) }, log: vi.fn() } };
}
