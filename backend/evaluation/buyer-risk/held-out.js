// backend/evaluation/buyer-risk/held-out.js — the held-out buyers 6201-6206 are measured once (buyer risk B3a, for the measurement of B3b). Same
// pattern as evaluation/seller-risk/detection/measure.js: every refusal comes before the first world is made, the report is written once
// and never over another one, a run that fails tells no figure and leaves a line. Nothing here was run on held-out seeds.
import { appendFileSync, existsSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cleanState, createGit, fault, writeOnce } from '../kya/verification-eval.js';
import { ASSUMPTIONS, planBuyers } from './simulator/plan.js';
import { assertSeed, SEEDS } from './simulator/seeds.js';

const REPORTS = fileURLToPath(new URL('./reports/', import.meta.url));
export const HELD_OUT_REPORT = path.join(REPORTS, 'buyer-priority-heldout-6201-6206.json');
/** Failed runs: time, commit and code. It has to be committed before the next run, because the tree must be clean. */
export const ATTEMPTS_FILE = path.join(REPORTS, 'buyer-priority-heldout-attempts.jsonl');

/** Also for a development run: once the held-out buyers are measured, nothing may be fitted any more. */
export function assertNotMeasured(reportFile = HELD_OUT_REPORT) { if (existsSync(reportFile)) throw fault('held_out_already_measured'); }

/**
 * @param {object} options measure: (world: (seed) => plan, seeds) => results, may be async; the only way to a held-out world. check: (commit) =>
 *   void, throws unless the rules and points are frozen; called before the first world. The rest is for tests.
 * @returns {Promise<object>} the report, already written; the caller prints figures only from it
 */
export async function measureHeldOutOnce({
  measure, check = () => {}, reportFile = HELD_OUT_REPORT, attemptsFile = ATTEMPTS_FILE, git = createGit(), worldOf = (seed) => planBuyers({ seed, purpose: 'held_out' }),
}) {
  assertNotMeasured(reportFile);
  const { commit } = cleanState(git);
  await check(commit);
  try {
    const results = await measure((seed) => worldOf(assertSeed(seed, 'held_out')), SEEDS.held_out);
    const report = { kind: 'held_out', simulator: ASSUMPTIONS.version, seeds: [...SEEDS.held_out], commit, results };
    const after = git.state();
    if (after.commit !== commit || after.changed.length > 0) throw fault('tree_changed_during_run');
    mkdirSync(path.dirname(reportFile), { recursive: true });
    writeOnce(reportFile, report, 'held_out_already_measured');
    return report;
  } catch (err) {
    const code = typeof err?.code === 'string' && /^\w{1,60}$/.test(err.code) ? err.code : 'failed';
    try {
      mkdirSync(path.dirname(attemptsFile), { recursive: true });
      appendFileSync(attemptsFile, `${JSON.stringify({ at: new Date().toISOString(), commit, code })}\n`);
    } catch { /* the reason of the failure matters more */ }
    throw err;
  }
}
