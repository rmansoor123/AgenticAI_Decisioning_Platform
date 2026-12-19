// npm run payments:export-training -- [--splits train,validation,test,calibration] [--out dir]   (free, offline, $0)
import path from 'path';
import { fileURLToPath } from 'url';
import { exportSplits, TRAINING_SPLIT_NAMES } from './training-export.js';

export const USAGE = 'Usage: npm run payments:export-training -- [--splits train,validation,test,calibration] [--out <dir>]\nFree and offline: replays seeded plans in memory; never reads or writes a live table.';

export async function main(argv = process.argv.slice(2), { log = console.log } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { log(USAGE); return 0; }
  const known = new Set(['--splits', '--out']);
  for (let i = 0; i < argv.length; i += 2) {
    if (!known.has(argv[i])) throw Object.assign(new Error(`unknown flag ${argv[i]}`), { code: 'bad_flag' });
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw Object.assign(new Error(`${argv[i]} needs a value`), { code: 'bad_flag' });
  }
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const splits = get('--splits') ? get('--splits').split(',') : [...TRAINING_SPLIT_NAMES];
  const m = await exportSplits({ splits, ...(get('--out') ? { outDir: path.resolve(get('--out')) } : {}), log });
  log(`[export] done: ${Object.entries(m.splits).map(([s, x]) => `${s} ${x.rows} rows / ${x.positives} positive`).join('; ')}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c)).catch((e) => { console.error(`payments:export-training: ${e.code || 'error'}: ${e.message}`); process.exit(1); });
}
