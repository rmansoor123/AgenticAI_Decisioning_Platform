// backend/evaluation/safety/classifier/active-pointer.js
/** The serving pointer the safety-lab reads at boot and on /classifier/reload:
 *  backend/safety-lab/models/safety-classifier/ACTIVE.json = { modelId, dir, activatedAt } (dir relative). */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const SAFETY_LAB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../safety-lab');
export const MODELS_DIR = path.join(SAFETY_LAB_DIR, 'models');
export const CLASSIFIER_DIR = path.join(MODELS_DIR, 'safety-classifier');
export const DATASETS_DIR = path.join(MODELS_DIR, 'datasets');
/** Phase c1: white-box probe bundles, same pointer format (models/probes/ACTIVE.json). */
export const PROBES_DIR = path.join(MODELS_DIR, 'probes');
/** Phase c2a: 7B probe bundles (native-mode / gap-metric probes) and steering bundles, same pointer format. */
export const PROBES_7B_DIR = path.join(MODELS_DIR, 'probes-qwen2.5-7b');
export const STEERING_DIR = path.join(MODELS_DIR, 'steering');
/** Phase c2b: self-trained SAE bundles and circuit-breaker adapters, same pointer format. */
export const SAE_DIR = path.join(MODELS_DIR, 'sae');
export const CIRCUIT_BREAKERS_DIR = path.join(MODELS_DIR, 'circuit-breakers');

export function readActivePointer(root = CLASSIFIER_DIR) {
  const file = path.join(root, 'ACTIVE.json');
  if (!existsSync(file)) return null;
  const pointer = JSON.parse(readFileSync(file, 'utf8'));
  const absRoot = path.resolve(root);
  const absDir = path.resolve(absRoot, String(pointer.dir));
  if (!absDir.startsWith(absRoot + path.sep)) throw new Error(`ACTIVE.json points outside ${path.basename(absRoot)}`);
  return { ...pointer, absDir };
}

export function writeActivePointer({ modelId, dirName }, root = CLASSIFIER_DIR) {
  if (typeof dirName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(dirName) || dirName.includes('..')) {
    throw new Error(`invalid model directory name ${dirName}`);
  }
  mkdirSync(root, { recursive: true });
  const tmp = path.join(root, `.ACTIVE.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ modelId, dir: dirName, activatedAt: new Date().toISOString() }, null, 2));
  renameSync(tmp, path.join(root, 'ACTIVE.json'));
}

/** Removes ACTIVE.json (used only to undo an activation whose registry write failed; the lab then serves nothing
 *  at its next reload, as before that activation). */
export function clearActivePointer(root = CLASSIFIER_DIR) {
  rmSync(path.join(root, 'ACTIVE.json'), { force: true });
}
