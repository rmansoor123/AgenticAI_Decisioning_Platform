// backend/evaluation/kya/hijack-classifier/held-out-scores.js — attempts log and kept scores of the held-out run (plan K5 Task 7). Pages are scored
// once: each batch of scores is kept beside the log under a hash of the head and of the pages, so a run that fails later is repeated with the
// same scores. They hold ids and numbers. The input files hold page texts: they lie in the git-ignored datasets folder and are deleted after use.
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { fault, sha256Of } from '../verification-eval.js';
import { readScores } from './calibrate.js';

/** So many pages at once as in the calibration: the memory that was measured there. */
export const BATCH_PAGES = 400;

const parsed = (lines, code) => { try { return lines.map(l => JSON.parse(l)); } catch { throw fault(code); } };
/** Every line that the log has or ever had in git: a deleted log does not make a run undone. */
export function readAttempts({ file, everLines = [] }) {
  const lines = [...new Set([...everLines, ...(existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [])].filter(l => l.trim() !== ''))];
  const entries = parsed(lines, 'attempts_log_broken');
  if (!entries.every(l => typeof l?.run === 'string' && /^[a-z0-9-]{1,64}$/.test(l.run) && typeof l.outcome === 'string')) throw fault('attempts_log_broken');
  const runs = [...Map.groupBy(entries, l => l.run)].map(([run, own]) => ({ run, repeat: own[0].repeat ?? null, last: own.at(-1).code ?? own.at(-1).outcome }));
  return { runs, scored: new Map(entries.filter(l => l.outcome === 'scored').map(l => [l.batch, l.scoresSha256])), spent: entries.some(l => l.outcome === 'report_written') };
}

/** [{ name, ids, input, key }] of rows { id, text }. */
export function batchesOf(name, rows, headSha256, size = BATCH_PAGES) {
  return Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => {
    const own = rows.slice(i * size, (i + 1) * size);
    const input = own.map(({ id, text }) => `${JSON.stringify({ id, text })}\n`).join('');
    return { name: `${name}-${i + 1}`, ids: own.map(r => r.id), input, key: sha256Of(`${headSha256}\n${input}`) };
  });
}

export class KeptScores {
  /** `dir`: beside the log. `datasets`: folder of the runs' working files. `attempts`: of readAttempts. */
  constructor({ dir, datasets, attempts }) { Object.assign(this, { dir, datasets, attempts }); }
  fileOf(key) { return path.join(this.dir, `${key}.jsonl`); }
  /** The scores of an earlier run for this batch: a map id -> row, or null. What the log knows must be there and unchanged. */
  find({ key, ids }) {
    const known = this.attempts.scored.get(key);
    const file = this.fileOf(key);
    if (existsSync(file)) {
      if (known && sha256Of(readFileSync(file)) !== known) throw fault('kept_scores_changed');
      return readScores(file, ids);
    }
    // died after Python wrote them and before they were kept
    for (const { run } of this.attempts.runs) {
      const left = path.join(this.datasets, run, `${key}.jsonl`);
      if (!existsSync(left) || (known && sha256Of(readFileSync(left)) !== known)) continue;
      try { const scores = readScores(left, ids); this.pending ??= []; this.pending.push({ key, left }); return scores; } catch { /* cut off while it was written: no score of it was ever read */ }
    }
    if (known) throw fault('kept_scores_missing');
    return null;
  }
  /** Gives the file its name in one step -> its sha256. */
  keep(key, from) {
    mkdirSync(this.dir, { recursive: true });
    const draft = path.join(this.dir, `${key}.tmp`);
    try {
      rmSync(draft, { force: true });
      copyFileSync(from, draft);
      if (!existsSync(this.fileOf(key))) linkSync(draft, this.fileOf(key));
    } finally { rmSync(draft, { force: true }); }
    return sha256Of(readFileSync(this.fileOf(key)));
  }
  /** Keeps what `find` met in the folder of an earlier run. */
  adopt(note) { for (const { key, left } of this.pending ?? []) note('scored', { batch: key, scoresSha256: this.keep(key, left), adopted: true }); this.pending = []; }
}

/** Writes `text` for Python, runs `work(file)` and deletes the file, however that ends. */
export function withInput(file, text, work) {
  writeFileSync(file, text, { flag: 'wx' });
  try { return work(file); } finally { rmSync(file, { force: true }); }
}
export const appendLine = (file, entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`);
