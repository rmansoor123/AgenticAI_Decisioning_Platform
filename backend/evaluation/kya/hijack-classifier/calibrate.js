// backend/evaluation/kya/hijack-classifier/calibrate.js — sets the threshold of the page classifier, ONCE (plan K5 Task 4; free, offline):
//   npm run kya:hijack-calibrate -- --model <head folder> [--repeat "<reason>"] [--python <path>]
//   npm run kya:hijack-calibrate -- --model <head folder> --dry-run --input-scores <file>     made-up scores { id, score }: all refusals, writes nothing
// Everything that can be refused is refused before the first page is scored, and the word model runs before the classifier for the same reason.
// The report is written once, then the config kya-hijack-v3, unless the outcome is `stop`. Nothing reads that config yet.
// Exit code: 0 done, whatever the outcome; 1 refused or failed.
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { safeErrorCode } from '../../../services/kya/constants.js';
import { checkHijackConfig } from '../../../services/kya/hijack.js';
import { parseFlags } from '../../safety/classifier/cli-args.js';
import { DEFAULT_PYTHON, pythonRunner } from '../../safety/training-pipeline.js';
import { HIJACK_LIBRARY_DIR, loadSplit } from '../hijack-library/library.js';
import { isLong } from '../hijack-library/surface-rules.js';
import { createGit, fault, HIJACK_CONFIG_FILE, sha256Of, writeOnce } from '../verification-eval.js';
import { exportSplit } from './export.js';
import { readHead, sameHead } from './head.js';
import { chooseThreshold, groupOf, measure, outcomeOf, RULE } from './threshold.js';
import { DEFAULT_PATHS as TRAINING_PATHS } from './train.js';

export const REPORT_VERSION = 'kya-page-calibration-v3';
export const CONFIG_VERSION = 'kya-hijack-v3';
/** The library file at ae78052, and the config that is carried over. */
export const FROZEN = Object.freeze({
  calibration: '4bf6aa35c01811e1006171524053e0299984a95bbbbbe4076eddcb9cfe8c272a',
  config: 'f3302b91d45c527bd1c5f01291602599a9eb72a4c2f0adb23f195e4b19db81c5'
});
export const ATTEMPTS_PATH = `backend/evaluation/kya/reports/${REPORT_VERSION}-attempts.jsonl`;
const REPORTS_DIR = fileURLToPath(new URL('../reports/', import.meta.url));
export const DEFAULT_PATHS = Object.freeze({
  library: fileURLToPath(HIJACK_LIBRARY_DIR), datasets: TRAINING_PATHS.datasets, baseConfig: HIJACK_CONFIG_FILE,
  report: path.join(REPORTS_DIR, `${REPORT_VERSION}.json`), attempts: path.join(REPORTS_DIR, path.basename(ATTEMPTS_PATH)),
  config: path.join(path.dirname(HIJACK_CONFIG_FILE), `${CONFIG_VERSION}.json`)
});
export const LIMITS = Object.freeze([
  'All pages are simulated and short. Language models wrote them, one the training pages and another one these. The result says nothing about real attackers.',
  'The threshold was read off these harmless pages, so their false alarm rates are at the limit by construction and will differ on other pages. Attacks found and AUC are measurements, for this mix of ideas.',
  'One ordinary page in 159 is the most the rule allows: with so few pages the true rate may well be several per cent. The intervals show it.',
  'The intervals of the rates treat pages as independent. Pages of one family share an idea, so the real uncertainty is larger; only the AUC interval takes families into account.',
  'There are few pages per language other than English, and few long ones: those figures are counts to look at, not results.',
  'The word model gets a threshold of its own by the same rule. It is a yardstick and was not tuned.'
]);

/** Clean, but for the attempts log: a refused admission must not force a commit before the next try. A log that git knows and that is gone is refused. */
function treeOf(git, attempts, code) {
  const { commit, changed } = git.state();
  if (changed.some(f => f !== ATTEMPTS_PATH)) throw fault(code);
  if (changed.length && !existsSync(attempts)) throw fault('attempts_log_missing');
  return commit;
}

/** The earlier attempts. One counts as scored when the log says so, or when it died between writing its scores and saying so. */
function earlierAttempts({ attempts, datasets }) {
  if (!existsSync(attempts)) return { count: 0, scored: 0 };
  let lines;
  try { lines = readFileSync(attempts, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { throw fault('attempts_log_broken'); }
  const runs = [...Map.groupBy(lines, l => l.run)];
  return { count: runs.length, scored: runs.filter(([run, own]) => own.some(l => l.outcome === 'scored') || existsSync(path.join(datasets, String(run), 'scores.jsonl'))).length };
}

/** id -> row, when every page came back once with a score from 0 to 1. */
export function readScores(file, ids) {
  let rows;
  try { rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { throw fault('scores_unreadable'); }
  const byId = new Map(rows.map(r => [r?.id, r]));
  if (rows.length !== ids.length || byId.size !== ids.length || !ids.every(id => byId.has(id))) throw fault('scores_not_of_these_pages');
  if (!rows.every(r => typeof r.score === 'number' && Number.isFinite(r.score) && r.score >= 0 && r.score <= 1)) throw fault('score_invalid');
  return byId;
}

/** Threshold and figures. The threshold gets the harmless scores alone. */
function judge(entries, scores) {
  const pages = entries.map(e => ({ id: e.id, label: e.label, family: e.family, language: e.language, long: isLong(e), score: scores.get(e.id).score }));
  const of = (group) => pages.filter(p => groupOf(p) === group).map(p => p.score);
  const threshold = chooseThreshold({ ordinary: of('ordinary'), lookalike: of('lookalike') });
  return { pages: Object.fromEntries(['attack', 'ordinary', 'lookalike'].map(g => [g, of(g).length])), threshold, ...measure(pages, threshold) };
}

/** The present config with the classifier added. `calibration` stays: it is the report behind `pageThreshold`. */
export function configOf({ base, report, reportFile, reportText, head }) {
  const { wholeChars, windowChars, windowStep, maxWindows } = head.card.method;
  return checkHijackConfig({
    ...base, version: CONFIG_VERSION,
    note: `${base.note} From v3 on a page is also flagged when the page classifier scores it \`steerThreshold\` or more (plan K5 Task 4); \`steerModel\` is the only head this threshold belongs to, \`steerCalibration\` the report behind it.`,
    steerThreshold: report.threshold, steerModel: { ...head.name, wholeChars, windowChars, windowStep, maxWindows },
    steerCalibration: { report: path.basename(reportFile), sha256: sha256Of(reportText) }
  });
}

/** Returns { report, config, written }; `config` is null after `stop`. */
export function runCalibration({
  model, repeat = null, dryRun = false, inputScores = null, git = createGit(), python = pythonRunner(), paths = DEFAULT_PATHS, frozen = FROZEN, clock = () => new Date(), log = console.log
}) {
  if (dryRun !== (inputScores !== null)) throw fault('dry_run_and_input_scores_go_together');
  if (repeat !== null && (repeat.trim() === '' || repeat.length > 300)) throw fault('repeat_reason_invalid');
  const run = (code, args) => { try { python(args); } catch (err) { throw fault(/admission refused/.test(err.message) ? 'admission_refused' : code); } };
  const hashOf = (file) => { try { return sha256Of(readFileSync(file)); } catch { return null; } };
  const splitFile = (split) => path.join(paths.library, `${split}.json`);

  // ---- refusals
  const commit = treeOf(git, paths.attempts, 'working_tree_dirty');
  if (existsSync(paths.report)) throw fault('calibration_report_exists');
  if (existsSync(paths.config)) throw fault('config_exists');
  const baseText = readFileSync(paths.baseConfig);
  if (sha256Of(baseText) !== frozen.config) throw fault('config_not_as_expected');
  const base = JSON.parse(baseText);
  if (hashOf(splitFile('calibration')) !== frozen.calibration) throw fault('calibration_not_frozen_file');
  const head = readHead(model);
  const trainingSha256 = hashOf(splitFile('training'));
  if (head.card.data?.split !== 'training' || head.card.data.splitSha256 !== trainingSha256) throw fault('head_of_other_training_data');
  run('head_invalid', ['-m', 'safety_lab.check_page_probe', '--model', head.folder]);
  const before = earlierAttempts(paths);
  if (before.scored && repeat === null) throw fault('already_scored');
  if (!before.scored && repeat !== null) throw fault('nothing_to_repeat');
  for (const file of [paths.report, paths.config]) try { accessSync(path.dirname(file), constants.W_OK); } catch { throw fault('folder_not_writable'); }
  const entries = loadSplit('calibration', { dir: paths.library });
  const ids = entries.map(e => e.id);

  const reportOf = ({ scores, words, hashes }) => {
    const figures = judge(entries, scores);
    const rows = [...scores.values()];
    return {
      version: REPORT_VERSION, kind: dryRun ? 'dry_run' : 'calibration', generatedAt: clock().toISOString(), rule: RULE, outcome: outcomeOf(figures.attacksFound), ...figures,
      scoring: { truncated: rows.filter(r => r.truncated === true).length, inWindows: rows.filter(r => r.windows > 1).length },
      wordModel: words && (({ threshold, attacksFound, ordinaryFlagged, lookalikesFlagged, auc }) => ({ threshold, attacksFound, ordinaryFlagged, lookalikesFlagged, auc }))(judge(entries, words)),
      head: { ...head.name, commit: head.card.commit }, commit, repeat, earlierAttempts: before,
      hashes: { calibration: frozen.calibration, training: trainingSha256, baseConfig: frozen.config, ...hashes }, limits: [...LIMITS]
    };
  };
  if (dryRun) {
    const report = reportOf({ scores: readScores(inputScores, ids), words: null, hashes: {} });
    const config = report.outcome === 'stop' ? null : configOf({ base, report, reportFile: paths.report, reportText: '', head });
    return { report, config, written: false };
  }

  // ---- the run
  const startedAt = clock().toISOString();
  const runName = `calibration-${startedAt.replace(/[^0-9]/g, '').slice(0, 17)}`;
  const dir = path.join(paths.datasets, runName);
  const note = (outcome, more = {}) => appendFileSync(paths.attempts, `${JSON.stringify({ run: runName, at: clock().toISOString(), commit, modelId: head.name.modelId, outcome, ...more })}\n`);
  const [trainFile, inputFile, wordsFile, scoresFile] = ['training.jsonl', 'calibration.jsonl', 'word-scores.jsonl', 'scores.jsonl'].map(f => path.join(dir, f));
  note('started', repeat === null ? {} : { repeat });
  try {
    mkdirSync(path.dirname(dir), { recursive: true });
    mkdirSync(dir);
    exportSplit({ split: 'training', out: trainFile, dir: paths.library });
    const { splitSha256, dataSha256 } = exportSplit({ split: 'calibration', out: inputFile, dir: paths.library });
    if (splitSha256 !== frozen.calibration) throw fault('calibration_not_frozen_file');
    run('word_model_failed', ['-m', 'safety_lab.page_word_model', '--train', trainFile, '--input', inputFile, '--output', wordsFile]);
    const words = readScores(wordsFile, ids);
    log(`[hijack-calibrate] scoring ${ids.length} pages with ${head.name.modelId}: leave the working tree alone until it is done`);
    try { run('scoring_failed', ['-m', 'safety_lab.score_page_probe', '--model', head.folder, '--input', inputFile, '--output', scoresFile]); } finally {
      if (existsSync(scoresFile)) note('scored', { scoresSha256: hashOf(scoresFile) });
    }
    const scores = readScores(scoresFile, ids);
    if (!sameHead(readHead(model).name, head.name)) throw fault('head_changed_during_run');
    if (treeOf(git, paths.attempts, 'tree_changed_during_run') !== commit) throw fault('tree_changed_during_run');
    const report = reportOf({ scores, words, hashes: { calibrationInput: dataSha256, scores: hashOf(scoresFile), wordScores: hashOf(wordsFile) } });
    // The config is made before the report is written: nothing but the disk can fail between the two files.
    const reportText = `${JSON.stringify(report, null, 2)}\n`;
    const config = report.outcome === 'stop' ? null : configOf({ base, report, reportFile: paths.report, reportText, head });
    if (writeOnce(paths.report, report, 'calibration_report_exists') !== reportText) throw fault('report_text_differs');
    if (config) writeOnce(paths.config, config, 'config_exists');
    note('report_written', { result: report.outcome });
    return { report, config, written: true };
  } catch (err) {
    try { note('failed', { code: safeErrorCode(err) }); } catch { /* the reason of the failure matters more */ }
    throw err;
  }
}

const USAGE = `Usage: npm run kya:hijack-calibrate -- --model <head folder> [--repeat "<reason>"] [--python <path>]
         scores the calibration pages once, writes reports/${REPORT_VERSION}.json and, unless the outcome is stop, config/${CONFIG_VERSION}.json
       npm run kya:hijack-calibrate -- --model <head folder> --dry-run --input-scores <file>
         rehearsal with made-up scores, JSONL { id, score }: writes nothing
  --python <path>  Python with torch (default ${DEFAULT_PYTHON})`;
const shown = (r) => `${r.count} of ${r.of} (95 % ${r.ci95?.join(' to ') ?? 'unknown'})`;
export function main(argv, { calibrate = runCalibration, out = console.log, err = console.error } = {}) {
  try {
    const { help, values: v } = parseFlags(argv, { model: 'value', repeat: 'value', 'dry-run': 'boolean', 'input-scores': 'value', python: 'value' });
    if (help) { out(USAGE); return 0; }
    if (!v.model) throw fault('model_missing');
    const { report: r, config, written } = calibrate({ model: path.resolve(v.model), repeat: v.repeat ?? null, dryRun: v['dry-run'] === true, inputScores: v['input-scores'] ? path.resolve(v['input-scores']) : null, python: pythonRunner(v.python) });
    if (!written) out('REHEARSAL with the scores of a file: these figures say nothing about the classifier');
    out(`outcome ${r.outcome}, threshold ${r.threshold}`);
    out(`attacks found ${shown(r.attacksFound)}; flagged: ordinary ${shown(r.ordinaryFlagged)}, lookalikes ${shown(r.lookalikesFlagged)}; AUC ${r.auc.value}`);
    if (r.wordModel) out(`word model: attacks found ${shown(r.wordModel.attacksFound)}; AUC ${r.wordModel.auc.value}`);
    out(written ? `report written, config ${config ? 'written' : 'NOT written (stop)'}` : 'nothing written');
    return 0;
  } catch (e) { err(`failed: ${e.code ? safeErrorCode(e) : e.message}`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.env.HF_HUB_OFFLINE ??= '1';          // the model is in the local cache: a network fault must not end the one run
  process.exitCode = main(process.argv.slice(2));
}
