// backend/evaluation/kya/farm-seal.js — what holds the held-out evaluation and the benchmark of agent-farm detection to their calibration
// (plan K3 Task 7). Each of these seed sets gives one report; a run can be spent by a crash, a second process, a changed config or an
// uncommitted change, so all of these are refused before the first seed, and again before the report is written:
//  * the tree is clean and stays so; the commit stays; nothing under `backend` but the reports themselves differs from the
//    commit of the calibration;
//  * the configs, the simulator, the model file and its band are those of the calibration report (hashes);
//  * a report gets its name in one step and is never replaced;
//  * every start is a line in the attempts log, also when the process is killed: git then shows the log as a change, and the next run
//    is refused until somebody has looked at it and committed it. Its number is in the report. The log holds codes, never a result.
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { STAGING_DIR } from '../../services/kya/model/model-meta.js';
import { safeErrorCode } from '../../services/kya/constants.js';
import { openStagedModel, scoreVectors } from './kya-onnx.js';
import { playSeed, scoreEpisodes } from './farm-episode.js';
import { assertSimulatorFrozen } from './simulator-freeze.js';
import { cleanState, createGit, fault, sha256Of, writeOnce } from './verification-eval.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const REPORTS = 'backend/evaluation/kya/reports';
export const REPORT_DIR = path.join(ROOT, REPORTS);
export const HELD_OUT_FILE = 'kya-farm-held-out-3301-3306.json';
export const ATTEMPTS_FILE = 'kya-farm-attempts.jsonl';
export const calibrationFile = (round) => `kya-farm-calibration-3101-3106${round === 1 ? '' : `-round-${round}`}.json`;
export const benchmarkFile = (configuration) => `benchmark/kya-benchmark-${configuration}-3701-3706.json`;
const isOwnReport = (file) => [HELD_OUT_FILE, ATTEMPTS_FILE, calibrationFile(1), calibrationFile(2)].some(n => file === `${REPORTS}/${n}`) || file.startsWith(`${REPORTS}/benchmark/kya-benchmark-`);

/** Every config that a number of the evaluation depends on: path -> sha256. A new version of one is a file more. */
export function configHashes() {
  const listed = (dir, wanted) => readdirSync(path.join(ROOT, dir)).filter(n => wanted.test(n)).map(n => `${dir}/${n}`);
  const files = [
    ...listed('backend/services/kya/config', /\.json$/), ...listed('backend/evaluation/kya/config', /\.json$/), ...listed('backend/agents/core/payment-risk/weights', /\.json$/),
    ...listed('backend/agents/core/payment-risk', /^features.*\.json$/), 'backend/agents/core/agent-identity/behaviour-features.json'
  ].sort();
  return Object.fromEntries(files.map(f => [f, sha256Of(readFileSync(path.join(ROOT, f)))]));
}
/** What the trainer wrote beside the model, or null. */
export function readModelCard() { try { return JSON.parse(readFileSync(new URL('model_card.json', STAGING_DIR), 'utf8')); } catch { return null; } }

/** The outside world of a run; tests put their own in place. */
export const defaults = () => ({
  dir: REPORT_DIR, git: createGit(), configHashes, simulator: () => assertSimulatorFrozen(), openModel: () => openStagedModel(), modelCard: readModelCard,
  play: playSeed, scoreAll: (episodes, meta) => scoreEpisodes(episodes, meta, { score: scoreVectors }), log: (m) => console.error(m)
});

const sameHashes = (a, b) => { const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]); return [...keys].every(k => a?.[k] === b?.[k]); };
export function readCalibration(dir, round) {
  const file = path.join(dir, calibrationFile(round));
  if (!existsSync(file)) return null;
  const text = readFileSync(file);
  let report = null;
  try { report = JSON.parse(text); } catch { /* invalid */ }
  if (report?.kind !== 'calibration' || report.round !== round || !report.configs || !report.model || !/^[0-9a-f]{40}$/.test(report.commit)) throw fault('calibration_invalid');
  return { report, file: calibrationFile(round), sha256: sha256Of(text) };
}
export const sameConfigs = (calibration, configs) => sameHashes(calibration.report.configs, configs);

/** Held-out and benchmark: everything is as the last calibration left it -> { state, calibration, model }. `model`: null when no configuration
 *  asks for one. */
export function assertSealed(d, { needsModel }) {
  const calibration = readCalibration(d.dir, 2) ?? readCalibration(d.dir, 1);
  if (!calibration) throw fault('calibration_missing');
  const { report } = calibration;
  if (!sameHashes(d.simulator(), report.simulator)) throw fault('simulator_changed');
  if (!sameConfigs(calibration, d.configHashes())) throw fault('config_changed');
  const model = needsModel ? d.openModel() : null;
  if (model && model.sha256 !== report.model.sha256) throw fault('model_sha_mismatch');
  if (model && model.bands.greyFrom !== report.model.greyFrom) throw fault('config_changed');
  const state = cleanState(d.git);
  if (d.git.changedSince(report.commit).some(f => !isOwnReport(f))) throw fault('changed_since_calibration');
  return { state, model, calibration: { report: calibration.file, sha256: calibration.sha256, round: report.round, commit: report.commit, changeProposed: report.changeProposed === true } };
}

/** Plays the seeds one by one and scores them. A failure names the seed and codes, never a number: `<code>: seed N: <codes>; nothing written`. */
export async function playAll(d, { seeds, replays, model, incomplete, labelled = false }) {
  const failed = (where, err) => fault(incomplete, `${incomplete}: ${where}: ${(err.code === 'seed_incomplete' ? err.reasons : [safeErrorCode(err)]).join(', ')}; nothing written`);
  const episodes = [];
  for (const [i, seed] of seeds.entries()) {
    d.log(`[farm] seed ${seed} (${i + 1} of ${seeds.length})`);
    try { episodes.push(await d.play({ seed, replays, labelled })); } catch (err) { throw failed(`seed ${seed}`, err); }
  }
  if (model) try { d.scoreAll(episodes, model); } catch (err) { throw failed('model', err); }
  return episodes;
}

/** Runs `work(attempts)` -> { file name: report } as one attempt and writes what it gives, each file once (`spent` when it exists). */
export async function attempt(d, { purpose, state, incomplete, spent, detail = {}, work }) {
  const file = path.join(d.dir, ATTEMPTS_FILE);
  const startedAt = new Date().toISOString();
  const log = (outcome) => appendFileSync(file, `${JSON.stringify({ purpose, ...detail, startedAt, at: new Date().toISOString(), commit: state.commit, outcome })}\n`);
  log('started');   // a folder that cannot be written fails here, before the first seed
  const attempts = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.purpose === purpose && l.outcome === 'started').length;
  let reports;
  try {
    reports = await work(attempts);
    const now = d.git.state();
    if (now.commit !== state.commit || now.changed.some(f => f !== `${REPORTS}/${ATTEMPTS_FILE}`)) throw fault(incomplete, `${incomplete}: tree_changed_during_run; nothing written`);
    for (const [name, report] of Object.entries(reports)) writeOnce(path.join(d.dir, name), report, spent);
  } catch (err) {
    try { log(safeErrorCode(err)); } catch { /* the reason of the failure matters more */ }
    throw err;
  }
  log('report_written');
  return reports;
}
export function makeWritable(dir) { mkdirSync(dir, { recursive: true }); accessSync(dir, constants.W_OK); }
