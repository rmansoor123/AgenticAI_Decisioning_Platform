// backend/evaluation/kya/farm-seal.js — what holds the held-out evaluation and the benchmark of agent-farm detection to their calibration
// (plan K3 Task 7). Each of these seed sets gives one report; a run can be spent by a crash, a second process, a changed config or an
// uncommitted change, so all of these are refused before the first seed, and again before the report is written:
//  * the tree is clean and stays so; the commit stays; nothing under `backend` but the reports themselves differs from the
//    commit of the calibration;
//  * the configs, the simulator, the model file and its band are those of the calibration report (hashes);
//  * a report gets its name in one step and is never replaced. A run stays spent when its report is gone: the attempts log names every file that was
//    written, and what the log or the reports ever held in the git history counts too, on any branch and on any commit the reflog still knows. What cannot
//    be seen: a report and a log both deleted before anybody committed them; a commit that no ref and no reflog has any more; a clone that was
//    made from the earlier history;
//  * every start is a line in the attempts log, also when the process is killed: git then shows the log as a change, and the next run
//    is refused until somebody has looked at it and committed it. Its number is in the report. The log holds codes, never a result.
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readFileSync, readdirSync } from 'fs';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { STAGING_DIR } from '../../services/kya/model/model-meta.js';
import { safeErrorCode } from '../../services/kya/constants.js';
import { loadRuleConfigs } from './farm-dev.js';
import { openStagedModel, scoreVectors } from './kya-onnx.js';
import { assertPlayable, playSeed, scoreEpisodes } from './farm-episode.js';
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

const WEIGHTS_DIR = 'backend/agents/core/payment-risk/weights';
const TRUST_FILE = 'backend/agents/core/payment-risk/agent-trust.js';
/** The farm rule and the Payments weights that the code loads: { farm, behaviour, weights }. KYA does not import Payments, so the version of the
 *  weights is read from the text of its loader; the replay's scores name the one they used, and the calibration compares the two. */
export function rulesInUse() {
  const named = [...readFileSync(path.join(ROOT, TRUST_FILE), 'utf8').matchAll(/agent-weights-v(\d+)\.json/g)].map(m => Number(m[1]));
  if (!named.length) throw fault('weights_version_unknown');
  const weights = JSON.parse(readFileSync(path.join(ROOT, WEIGHTS_DIR, `agent-weights-v${Math.max(...named)}.json`), 'utf8'));
  if (!weights.behaviour) throw fault('weights_version_unknown');
  const rule = loadRuleConfigs();
  const compose = readFileSync(path.join(ROOT, 'backend/services/kya/behaviour/compose.js'), 'utf8');   // what the job runs with must be what is measured
  if (!Object.values(rule).every(c => compose.includes(`load('${c.version}')`))) throw fault('rule_versions_differ');
  return { ...rule, weights };
}

/** createGit, and what the history of every branch and of the reflog holds of a file: the lines that were ever added to it, and whether it was
 *  ever there. `fileAt`: its text at a commit. */
export function createFarmGit(root = ROOT) {
  const git = (...args) => { try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); } catch { throw fault('git_unavailable'); } };
  return {
    ...createGit(root),
    linesEver: (file) => git('log', '--all', '--reflog', '-m', '-p', '--no-color', '--no-ext-diff', '--no-textconv', '--format=', '--', file).split('\n').filter(l => /^\+(?!\+\+ )/.test(l)).map(l => l.slice(1)),
    everHad: (file) => git('log', '--all', '--reflog', '-1', '--format=%H', '--', file).trim() !== '',
    fileAt: (commit, file) => git('show', `${commit}:${file}`)
  };
}

/** Every entry of the attempts log, now and ever. A file that is not a log refuses. */
function attemptsEver(d) {
  const file = path.join(d.dir, ATTEMPTS_FILE);
  const lines = [...(existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []), ...d.git.linesEver(`${REPORTS}/${ATTEMPTS_FILE}`)].filter(l => l.trim() !== '');
  return [...new Set(lines)].map((l) => { try { return JSON.parse(l); } catch { throw fault('attempts_log_invalid'); } });
}
/** The report was written once: it is there, the log says so, or the history has it. */
export const isSpent = (d, name) => existsSync(path.join(d.dir, name)) || attemptsEver(d).some(a => a.outcome === 'report_written' && a.file === name) || d.git.everHad(`${REPORTS}/${name}`);

/** The outside world of a run; tests put their own in place. */
export const defaults = () => ({
  dir: REPORT_DIR, git: createFarmGit(), configHashes, inUse: rulesInUse, simulator: () => assertSimulatorFrozen(), openModel: () => openStagedModel(), modelCard: readModelCard,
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

/** The staged model and the card the trainer wrote for it. */
export function modelOf(d) {
  const model = d.openModel();
  if (d.modelCard()?.sha256 !== model.sha256) throw fault('model_card_mismatch');
  return model;
}
const assertSameModel = (model, report) => { if (model.sha256 !== report.model.sha256) throw fault('model_sha_mismatch'); };

// ---- the second round of the calibration
const ROUND_2_CONFIGS = [/^backend\/services\/kya\/config\/kya-(farm|behaviour)-v\d+\.json$/, /^backend\/agents\/core\/payment-risk\/weights\/agent-weights-v[1-9]\d*\.json$/];
const ROUND_2_LOADERS = ['backend/services/kya/behaviour/compose.js', 'backend/evaluation/kya/farm-dev.js', TRUST_FILE];
/** A loader without the names of the versions it loads. Version 0 of the weights is K2's and stays. */
const withoutVersions = (source) => source.replace(/\b(kya-farm|kya-behaviour)-v\d+|\b(agent-weights)-v[1-9]\d*/g, (_all, a, b) => `${a ?? b}-v*`);
const isRound2Config = (file) => ROUND_2_CONFIGS.some(re => re.test(file));
/** Tests name versions; nothing that is measured loads one. */
const isTest = (file) => /^backend\/.*\/__tests__\/.*\.test\.js$/.test(file);
/** Every value of a config by its path; what names or explains it is left out. */
function valuesOf(value, at = '') {
  if (value === null || typeof value !== 'object') return [[at, value]];
  return Object.entries(value).filter(([k]) => at !== '' || !['version', 'note', 'limits'].includes(k)).flatMap(([k, v]) => valuesOf(v, at === '' ? k : `${at}.${k}`));
}
const changesOf = (before, after) => {
  const [a, b] = [before, after].map(x => new Map(valuesOf(x)));
  return [...new Set([...a.keys(), ...b.keys()])].filter(k => a.get(k) !== b.get(k)).map(k => ({ at: k, to: b.get(k) }));
};
/** Round 2 measures what round 1 proposed and nothing else: `first` is round 1's report. */
export function assertProposedChange(d, first, { configs, simulator, model, inUse }) {
  if (!sameHashes(simulator, first.simulator)) throw fault('simulator_changed');
  assertSameModel(model, first);
  if (model.bands.greyFrom !== first.model.greyFrom) throw fault('model_sha_mismatch');
  const files = Object.keys({ ...first.configs, ...configs }).filter(f => first.configs[f] !== configs[f]);
  if (!files.every(isRound2Config)) throw fault('round_2_change_not_allowed');
  const { farmRule, paymentsWeights } = first;
  const allowed = [
    ...(farmRule?.decision === 'change_proposed' ? farmRule.moves.map(m => ({ at: `behaviour.families.${m.family}.${m.pattern}.${m.feature}`, to: m.to })) : []),
    ...(paymentsWeights?.decision === 'change_proposed' ? [['kya_behaviour_risk', 'behaviourRisk'], ['kya_operator_reputation', 'operatorReputation']].map(([id, k]) => ({ at: `weights.behaviour.weights.${id}`, to: paymentsWeights.chosen[k] })) : [])
  ];
  const changes = ['farm', 'behaviour', 'weights'].flatMap(part => changesOf(first.inUse[part], inUse[part]).map(c => ({ ...c, at: `${part}.${c.at}` })));
  if (!changes.length) throw fault('nothing_changed_since_round_1');
  if (!changes.every(c => allowed.some(a => a.at === c.at && a.to === c.to))) throw fault('round_2_change_not_allowed');
  const pair = changes.filter(c => c.at.startsWith('weights.'));   // one half of the chosen pair is not the pair
  const chosen = paymentsWeights?.chosen; const now = inUse.weights.behaviour.weights;
  if (pair.length && (now.kya_behaviour_risk !== chosen.behaviourRisk || now.kya_operator_reputation !== chosen.operatorReputation)) throw fault('round_2_change_not_allowed');
  if (!d.git.changedSince(first.commit).every(f => isOwnReport(f) || isRound2Config(f) || ROUND_2_LOADERS.includes(f) || isTest(f))) throw fault('changed_since_calibration');
  if (!ROUND_2_LOADERS.every(f => withoutVersions(d.git.fileAt(first.commit, f)) === withoutVersions(d.git.fileAt('HEAD', f)))) throw fault('changed_since_calibration');
}

/** Held-out and benchmark: everything is as the last calibration left it -> { state, calibration, model }. `model`: null when no configuration
 *  asks for one. */
export function assertSealed(d, { needsModel }) {
  const calibration = readCalibration(d.dir, 2) ?? readCalibration(d.dir, 1);
  if (!calibration) throw fault('calibration_missing');
  const { report } = calibration;
  if (!sameHashes(d.simulator(), report.simulator)) throw fault('simulator_changed');
  if (!sameConfigs(calibration, d.configHashes())) throw fault('config_changed');
  const model = needsModel ? d.openModel() : null;
  if (model) assertSameModel(model, report);
  if (model) modelOf(d);
  if (model && model.bands.greyFrom !== report.model.greyFrom) throw fault('config_changed');
  const state = cleanState(d.git);
  if (d.git.changedSince(report.commit).some(f => !isOwnReport(f))) throw fault('changed_since_calibration');
  return { state, model, calibration: { report: calibration.file, sha256: calibration.sha256, round: report.round, commit: report.commit, changeProposed: report.changeProposed === true } };
}

/** Plays the seeds one by one and scores them. A failure names the seed and codes, never a number: `<code>: seed N: <codes>; nothing written`. */
export async function playAll(d, { seeds, purpose, replays, model, incomplete, labelled = false }) {
  for (const seed of seeds) assertPlayable(seed, purpose);
  const failed = (where, err) => fault(incomplete, `${incomplete}: ${where}: ${(err.code === 'seed_incomplete' ? err.reasons : [safeErrorCode(err)]).join(', ')}; nothing written`);
  const episodes = [];
  for (const [i, seed] of seeds.entries()) {
    d.log(`[farm] seed ${seed} (${i + 1} of ${seeds.length})`);
    try { episodes.push(await d.play({ seed, purpose, replays, labelled })); } catch (err) { throw failed(`seed ${seed}`, err); }
  }
  if (model) try { d.scoreAll(episodes, model); } catch (err) { throw failed('model', err); }
  return episodes;
}

/** Runs `work(attempts)` -> { file name: report } as one attempt and writes what it gives, each file once (`spent` when it exists), and a log
 *  line for each. */
export async function attempt(d, { purpose, state, incomplete, spent, detail = {}, work }) {
  const file = path.join(d.dir, ATTEMPTS_FILE);
  const startedAt = new Date().toISOString();
  const id = randomUUID();   // two attempts of the same moment are two
  const log = (outcome, more = {}) => appendFileSync(file, `${JSON.stringify({ purpose, ...detail, id, startedAt, at: new Date().toISOString(), commit: state.commit, outcome, ...more })}\n`);
  log('started');   // a folder that cannot be written fails here, before the first seed
  const attempts = attemptsEver(d).filter(l => l.purpose === purpose && l.outcome === 'started').length;
  let reports;
  try {
    reports = await work(attempts);
    const now = d.git.state();
    if (now.commit !== state.commit || now.changed.some(f => f !== `${REPORTS}/${ATTEMPTS_FILE}`)) throw fault(incomplete, `${incomplete}: tree_changed_during_run; nothing written`);
    for (const [name, report] of Object.entries(reports)) {
      writeOnce(path.join(d.dir, name), report, spent);
      log('report_written', { file: name });
    }
  } catch (err) {
    try { log(safeErrorCode(err)); } catch { /* the reason of the failure matters more */ }
    throw err;
  }
  return reports;
}
export function makeWritable(dir) { mkdirSync(dir, { recursive: true }); accessSync(dir, constants.W_OK); }
