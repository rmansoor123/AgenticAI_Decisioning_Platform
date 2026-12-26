// backend/evaluation/kya/hijack-classifier/held-out-scores.js — attempts log and kept scores of the held-out run (plan K5 Task 7). Pages are scored
// once: each batch of scores is kept beside the log under a hash of the head and of the pages, so a run that fails later is repeated with the
// same scores. They hold ids and numbers. The input files hold page texts: they lie in the git-ignored datasets folder and are deleted after use.
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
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
  const at = (l) => String(l.at ?? '');   // lines out of the history come in another order
  entries.sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
  const runs = [...Map.groupBy(entries, l => l.run)].map(([run, own]) => ({ run, start: own.find(l => l.outcome === 'started') ?? null, outcome: own.at(-1).code ?? own.at(-1).outcome, batchesScored: entries.filter(l => l.outcome === 'scored' && (l.adopted ?? l.run) === run).length }));
  return { runs, scored: new Map(entries.filter(l => l.outcome === 'scored').map(l => [l.batch, l.scoresSha256])), spent: entries.some(l => l.outcome === 'report_written') };
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** What differs between `inputs` and those of any earlier attempt, by name. A repeat with other texts, another threshold or another detector would be a
 *  second choice after a look at the first. It does not matter how far the attempt got. `except`: not known yet. */
export function changedInputs(attempts, inputs, except = []) {
  if (!attempts.runs.every(({ start }) => isObject(start?.inputs) && isObject(start.tool))) throw fault('attempts_log_broken');
  const differs = (a) => [...new Set([...Object.keys(a), ...Object.keys(inputs)])].filter(k => !except.includes(k) && JSON.stringify(a[k]) !== JSON.stringify(inputs[k]));
  return [...new Set(attempts.runs.flatMap(r => differs(r.start.inputs)))];
}
/** The earlier attempts for the report. `tool`: the hashes of the tool's files now. `found`: of KeptScores.adopt, the runs whose scores nobody had logged. */
export const earlierRunsOf = (attempts, tool, found) => attempts.runs.map(({ run, start, outcome, batchesScored: logged }) => [run, start, outcome, logged + found.filter(r => r === run).length]).map(([run, start, outcome, batchesScored]) => ({
  run, commit: start.commit, repeat: start.repeat ?? null, outcome, batchesScored, beforeAnyScore: batchesScored === 0,
  changedToolFiles: [...new Set([...Object.keys(start.tool), ...Object.keys(tool)])].filter(f => start.tool[f] !== tool[f])
}));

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
  /** Of the kept file. */
  sha256(key) { return sha256Of(readFileSync(this.fileOf(key))); }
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
      try { const scores = readScores(left, ids); this.pending ??= []; this.pending.push({ key, left, run }); return scores; } catch { /* cut off while it was written: no score of it was ever read */ }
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
    return this.sha256(key);
  }
  /** Keeps what `find` met in the folders of earlier runs, and logs under which run it was scored -> those runs, one per batch. */
  adopt(note) {
    const found = this.pending ?? [];
    this.pending = [];
    for (const { key, left, run } of found) note('scored', { batch: key, scoresSha256: this.keep(key, left), adopted: run });
    return found.map(f => f.run);
  }
}

export const runNameOf = (iso) => `held-out-${iso.replace(/[^0-9]/g, '').slice(0, 17)}`;
const RUN_DIR = /^held-out-\d{17}$/;
const INPUT_FILE = /^(words|memory|pages-\d+|purchases-\d+)\.input\.jsonl$/;
/** Deletes the files with page texts that a killed run left, by the names that this tool gives, in its own folders. */
export function removeLeftInputs(datasets) {
  if (!existsSync(datasets)) return;
  for (const dir of readdirSync(datasets, { withFileTypes: true }).filter(d => d.isDirectory() && RUN_DIR.test(d.name)).map(d => path.join(datasets, d.name))) {
    for (const f of readdirSync(dir, { withFileTypes: true })) if (f.isFile() && INPUT_FILE.test(f.name)) rmSync(path.join(dir, f.name));
  }
}
/** Writes `text` for Python, runs `work(file)` and deletes the file, however that ends. */
export function withInput(file, text, work) {
  writeFileSync(file, text, { flag: 'wx' });
  try { return work(file); } finally { rmSync(file, { force: true }); }
}
export const appendLine = (file, entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`);
