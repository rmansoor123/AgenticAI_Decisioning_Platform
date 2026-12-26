// backend/evaluation/kya/hijack-classifier/held-out-pins.js — what the report of the held-out run names by hash (plan K5 Task 7): every file its
// figures depend on. The list of K2 (DETECTOR_FILES in ../verification-eval.js) stays as it is. The head is pinned by its own hashes.
import { readFileSync } from 'fs';
import { fault, sha256Of } from '../verification-eval.js';

const HERE = 'evaluation/kya/hijack-classifier';
/** The tool of this run alone: only these may be mended between a run that failed and its repeat. */
export const TOOL_FILES = Object.freeze([...['held-out', 'held-out-figures', 'held-out-pins', 'held-out-plan', 'held-out-replay', 'held-out-scores', 'held-out-texts'].map(f => `${HERE}/${f}.js`), `${HERE}/held_out_preflight.py`]);
/** Under backend/. */
export const PINNED_FILES = Object.freeze([
  ...['hijack', 'page-scan', 'steer-scan', 'later-assessment', 'first-met', 'verification-service', 'services', 'monitor', 'actions', 'policies/kya-pack', 'stores', 'constants', 'keyed-lock', 'timeouts', 'simulator/page-texts', 'simulator/score', 'simulator/score-k2'].map(f => `services/kya/${f}.js`),
  'services/kya/config/kya-hijack-v3.json', 'services/kya/config/kya-actions-v1.json',
  'services/ato/constants.js', 'agents/core/agent-identity/reason-codes.js', 'agents/core/agent-identity/verification.js', 'agents/core/agent-identity/hijack-signals.js', 'agents/core/input-sanitizer.js',
  ...['constants', 'layers/rules-layer', 'safety-cascade', 'policies/agent-safety-pack'].map(f => `agents/core/safety/${f}.js`),
  // scoring: the two commands and every module of the lab that they load
  ...['score_page_probe', 'page_probe', 'check_page_probe', 'page_word_model', 'train_page_probe', 'train_probes', 'train_classifier', 'streamed', 'sentinel', 'models', 'classifier', 'probes', 'bundles', 'config', 'resources'].map(f => `safety-lab/safety_lab/${f}.py`),
  'evaluation/kya/hijack-library/training.json',   // of the word model
  ...['replay', 'seeds', 'verification-eval', 'hijack-library/library', 'hijack-library/surface-rules'].map(f => `evaluation/kya/${f}.js`),
  ...['threshold', 'calibrate', 'export', 'head'].map(f => `${HERE}/${f}.js`), ...TOOL_FILES
]);
export function pinnedHashes(files = PINNED_FILES) {
  const hashOf = (f) => { try { return sha256Of(readFileSync(new URL(`../../../${f}`, import.meta.url))); } catch { throw fault('pinned_file_missing'); } };
  return Object.fromEntries(files.map(f => [f, hashOf(f)]));
}
