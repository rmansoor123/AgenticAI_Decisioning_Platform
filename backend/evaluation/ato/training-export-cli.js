// backend/evaluation/ato/training-export-cli.js — npm run ato:export-training (free, offline; plan ATO-4 ruling 4).
import path from 'path';
import { fileURLToPath } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { writeTrainingExport } from './training-export.js';
import { TRAINING_SPLITS } from './seeds.js';

export const USAGE = `Usage: npm run ato:export-training -- [--out DIR] [--splits train,validation,test] [--max-seeds N]
  --out DIR       output directory (default backend/ml-training/ato/data, gitignored)
  --splits LIST   which splits to write (default all three)
  --max-seeds N   at most N seeds per split (quick runs; the trainer refuses a manifest with fewer seeds than seeds.js unless --allow-partial)
Free and offline: seeded simulator replays on an in-memory db (no Postgres, Kafka, Redis or LLM).`;
const FLAGS = Object.freeze({ out: 'value', splits: 'value', 'max-seeds': 'value' });
const DEFAULT_OUT = fileURLToPath(new URL('../../ml-training/ato/data', import.meta.url));

export async function runExportCli({ argv = process.argv, log = console.log } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const v = parsed.values;
  const names = v.splits === undefined ? Object.keys(TRAINING_SPLITS) : v.splits.split(',').map(s => s.trim()).filter(Boolean);
  const bad = names.filter(n => !Object.hasOwn(TRAINING_SPLITS, n));
  if (bad.length) throw new Error(`unknown split(s): ${bad.join(',')}`);
  const maxSeeds = v['max-seeds'] === undefined ? Infinity : Number(v['max-seeds']);
  if (!(maxSeeds === Infinity || (Number.isInteger(maxSeeds) && maxSeeds >= 1))) throw new Error('--max-seeds must be a positive integer');
  const manifest = await writeTrainingExport({ outDir: v.out ? path.resolve(v.out) : DEFAULT_OUT, splits: Object.fromEntries(names.map(n => [n, TRAINING_SPLITS[n]])), maxSeeds, log });
  for (const [n, s] of Object.entries(manifest.splits)) log(`${n}: ${s.seeds.length} seeds, ${s.rows} rows, ${s.positives} positive, labels ${JSON.stringify(s.labels)}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runExportCli().then((c) => process.exit(c)).catch((err) => { console.error(`ato:export-training: ${err.code || err.message}`); process.exit(1); });
}
