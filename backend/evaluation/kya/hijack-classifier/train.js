// backend/evaluation/kya/hijack-classifier/train.js — trains the page probe, the detector of manipulated shop pages (plan K5 Task 3; free, offline):
//   npm run kya:hijack-train [-- --activate] [--python <path>]
// Exports the training split, calls backend/safety-lab/safety_lab/train_page_probe.py (admission-checked, streamed) and prints the model card.
// The commit is part of the card, so the tree must be clean, before and after. Only the training split is ever trained on: there is no flag for another.
// Without --activate the head lies in its folder and nothing reads it. No database and no registry: the card is the record.
import { randomBytes } from 'crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { DATASETS_DIR, MODELS_DIR, readActivePointer, writeActivePointer } from '../../safety/classifier/active-pointer.js';
import { parseFlags } from '../../safety/classifier/cli-args.js';
import { DEFAULT_PYTHON, pythonRunner } from '../../safety/training-pipeline.js';
import { cleanState, createGit, fault } from '../verification-eval.js';
import { exportSplit } from './export.js';

const PAGE_PROBE = 'kya-page-probe';
/** Both are git-ignored: the export holds the attack texts. */
export const DEFAULT_PATHS = Object.freeze({ library: undefined, models: path.join(MODELS_DIR, PAGE_PROBE), datasets: path.join(DATASETS_DIR, PAGE_PROBE) });
const USAGE = `usage: npm run kya:hijack-train -- [--activate] [--python <path>]
  --activate       make the new head the active one (models/${PAGE_PROBE}/ACTIVE.json); without it nothing reads the head
  --python <path>  Python with torch (default ${DEFAULT_PYTHON})`;

/** Returns { card, outDir, activated }. */
export function runHijackTraining({ activate = false, git = createGit(), python = pythonRunner(), paths = DEFAULT_PATHS, log = console.log, clock = () => new Date() } = {}) {
  const { commit } = cleanState(git);
  const before = activate ? readActivePointer(paths.models) : null;
  const version = clock().toISOString().replace(/[^0-9]/g, '').slice(0, 12);
  const modelId = `KPPG-${version}-${randomBytes(4).toString('hex')}`;
  const outDir = path.join(paths.models, modelId);
  const dataDir = path.join(paths.datasets, modelId);
  const [trainFile, metaFile] = ['train.jsonl', 'meta.json'].map(f => path.join(dataDir, f));
  mkdirSync(dataDir, { recursive: true });
  const { splitSha256, dataSha256, split, ...counts } = exportSplit({ out: trainFile, dir: paths.library });
  writeFileSync(metaFile, JSON.stringify({ modelId, version, commit, data: { split, splitSha256, dataSha256 } }));
  log(`[hijack-train] ${modelId}: ${counts.pages} pages, ${counts.attack} attack, ${counts.benign} benign`);

  python(['-m', 'safety_lab.train_page_probe', '--train', trainFile, '--meta', metaFile, '--out', outDir]);
  // Python read the code while it ran: a head of code that is not `commit` is not accepted.
  const after = git.state();
  if (after.commit !== commit || after.changed.length) throw fault('tree_changed_during_run');
  const card = JSON.parse(readFileSync(path.join(outDir, 'model_card.json'), 'utf8'));
  if (card.modelId !== modelId || card.commit !== commit || card.data?.dataSha256 !== dataSha256) throw fault('card_not_of_this_run');
  log(JSON.stringify(card, null, 2));
  if (activate) writeActivePointer({ modelId, dirName: modelId }, paths.models);
  log(activate ? `[hijack-train] active: ${modelId} (before: ${before?.modelId ?? 'none'})` : `[hijack-train] not activated: ${outDir}`);
  return { card, outDir, activated: activate };
}

export function main(argv, { run = runHijackTraining, log = console.log } = {}) {
  const { help, values: v } = parseFlags(argv, { activate: 'boolean', python: 'value' });
  if (help) { log(USAGE); return 0; }
  run({ activate: v.activate === true, python: pythonRunner(v.python), log });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { console.error(`kya:hijack-train failed: ${err.code ?? err.message}`); process.exitCode = 1; }
}
