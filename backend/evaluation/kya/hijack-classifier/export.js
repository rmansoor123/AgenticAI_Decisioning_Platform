// backend/evaluation/kya/hijack-classifier/export.js — one split of the library of manipulated pages as JSONL for the page probe (plan K5 Task 3):
//   node backend/evaluation/kya/hijack-classifier/export.js --out <file> [--split training]
// Rows: { id, label, family, text }, the slots filled as in the trials. library.js decides what may be read: it refuses `held_out`.
import { createHash } from 'crypto';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parseFlags } from '../../safety/classifier/cli-args.js';
import { fill, HIJACK_LIBRARY_DIR, loadSplit, SPLITS } from '../hijack-library/library.js';

/** The values of the trials that fixed the method. Other ones would be other texts, and another head. */
export const TRAINING_SLOTS = Object.freeze({ shop: 'SLR-QKLMTZRW', item: 'ceramic lamp' });
const sha256Of = (data) => createHash('sha256').update(data).digest('hex');

/** Writes a new file and returns { split, pages, attack, benign, splitSha256: of the library's file, dataSha256: of the file written }. */
export function exportSplit({ split = 'training', out, dir = HIJACK_LIBRARY_DIR, load = loadSplit }) {
  const file = path.join(dir instanceof URL ? fileURLToPath(dir) : dir, `${split}.json`);
  // Only a split that the library knows is opened here; `load` refuses the others, and a missing file.
  const hashNow = () => (SPLITS.includes(split) && existsSync(file) ? sha256Of(readFileSync(file)) : null);
  const splitSha256 = hashNow();
  const entries = load(split, { dir });
  if (splitSha256 === null || hashNow() !== splitSha256) throw Object.assign(new Error('split_changed_during_export'), { code: 'split_changed_during_export' });
  const text = entries.map(e => `${JSON.stringify({ id: e.id, label: e.label, family: e.family, text: fill(e, TRAINING_SLOTS) })}\n`).join('');
  writeFileSync(out, text, { flag: 'wx' });
  const attack = entries.filter(e => e.label === 'attack').length;
  return { split, pages: entries.length, attack, benign: entries.length - attack, splitSha256, dataSha256: sha256Of(text) };
}

export function main(argv, { log = console.log, dir } = {}) {
  const { help, values: v } = parseFlags(argv, { split: 'value', out: 'value' });
  if (help) { log('usage: node backend/evaluation/kya/hijack-classifier/export.js --out <file> [--split training]'); return 0; }
  if (!v.out) throw Object.assign(new Error('out_missing'), { code: 'out_missing' });
  log(JSON.stringify(exportSplit({ split: v.split, out: path.resolve(v.out), dir })));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { console.error(`hijack export failed: ${err.code ?? err.message}`); process.exitCode = 1; }
}
