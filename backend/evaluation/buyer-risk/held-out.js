// backend/evaluation/buyer-risk/held-out.js — the held-out buyers 6201-6206 are measured once (buyer risk B3a, for the measurement of B3b). After
// evaluation/seller-risk/detection/measure.js, and stricter: every refusal comes before the first world is made, a line says that a run
// started before it can see anything, and as long as that line has no end no other run begins. A run that was killed or failed may have
// printed figures, so a person looks first and adds a line by hand: {"state":"cleared","by":"who","why":"what happened, were figures seen"}.
// The tree must be clean, so that line has to be committed. Nothing here was run on held-out seeds.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cleanState, createGit, fault, writeOnce } from '../kya/verification-eval.js';
import { ASSUMPTIONS, planBuyers } from './simulator/plan.js';
import { assertSeed, SEEDS } from './simulator/seeds.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const REPORTS = fileURLToPath(new URL('./reports/', import.meta.url));
export const HELD_OUT_REPORT = path.join(REPORTS, 'buyer-priority-heldout-6201-6206.json');
/** One line for each start and end: time, commit, state, and the code of a failure. Never a figure. */
export const ATTEMPTS_FILE = path.join(REPORTS, 'buyer-priority-heldout-attempts.jsonl');

const isText = (v) => typeof v === 'string' && v.trim() !== '';
/** Starts that nobody ended: 'finished' ends one for good, 'cleared' by a named person ends all before it. */
function openStarts(attemptsFile) {
  if (!existsSync(attemptsFile)) return 0;
  let lines;
  try { lines = readFileSync(attemptsFile, 'utf8').split('\n').filter(isText).map(l => JSON.parse(l)); } catch { throw fault('attempts_unreadable'); }
  if (lines.some(l => l?.state === 'finished')) throw fault('held_out_already_measured');
  const cleared = lines.findLastIndex(l => l?.state === 'cleared' && isText(l.by) && isText(l.why));
  return lines.slice(cleared + 1).filter(l => l?.state === 'started').length;
}

/** Also for a development run: once held-out buyers were seen, nothing may be fitted any more. */
export function assertNotMeasured({ reportFile = HELD_OUT_REPORT, attemptsFile = ATTEMPTS_FILE } = {}) {
  if (existsSync(reportFile)) throw fault('held_out_already_measured');
  if (openStarts(attemptsFile) > 0) throw fault('attempt_not_cleared');
}

/**
 * @param {object} options measure: (world: (seed) => plan, seeds) => results, may be async; the only way to a held-out world; it prints no
 *   figures. check: (commit) => void, required: throws unless the rules and points are frozen; called before the first world. The rest is for tests.
 * @returns {Promise<object>} the report, already written; the caller prints figures only from it
 */
export async function measureHeldOutOnce({
  measure, check, reportFile = HELD_OUT_REPORT, attemptsFile = ATTEMPTS_FILE, git = createGit(), worldOf = (seed) => planBuyers({ seed, purpose: 'held_out' }),
}) {
  if (typeof check !== 'function') throw fault('check_missing');
  assertNotMeasured({ reportFile, attemptsFile });
  const { commit } = cleanState(git);
  await check(commit);
  const note = (state, more = {}) => { mkdirSync(path.dirname(attemptsFile), { recursive: true }); appendFileSync(attemptsFile, `${JSON.stringify({ at: new Date().toISOString(), commit, state, ...more })}\n`); };
  note('started');
  try {
    if (openStarts(attemptsFile) !== 1) throw fault('attempt_not_cleared');   // another run began at the same time
    const results = await measure((seed) => worldOf(assertSeed(seed, 'held_out')), SEEDS.held_out);
    const report = { kind: 'held_out', simulator: ASSUMPTIONS.version, seeds: [...SEEDS.held_out], commit, results };
    const after = git.state(), own = path.relative(ROOT, attemptsFile);
    if (after.commit !== commit || after.changed.some(f => f !== own)) throw fault('tree_changed_during_run');
    writeOnce(reportFile, report, 'held_out_already_measured');
    note('finished');
    return report;
  } catch (err) {
    try { note('failed', { code: typeof err?.code === 'string' && /^\w{1,60}$/.test(err.code) ? err.code : 'failed' }); } catch { /* the start stands there without an end, which blocks as well */ }
    throw err;
  }
}
