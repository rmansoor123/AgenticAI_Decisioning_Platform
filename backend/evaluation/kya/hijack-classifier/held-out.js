// backend/evaluation/kya/hijack-classifier/held-out.js — the single held-out run of the page classifier (plan K5 Task 7; free, offline):
//   npm run kya:hijack-held-out -- --model <head folder> --texts <folder> --confirm-held-out [--repeat "<reason>"] [--python <path>]
//   npm run kya:hijack-held-out -- --dry-run --texts <folder> --input-scores <file> [--model <head folder>]     made-up texts and scores: writes nothing
// Part 1 scores the held-out pages once with the calibrated head at the threshold of kya-hijack-v3. Part 2 plays purchases on seeds of their own with these
// texts in the pages (held-out-plan.js, held-out-replay.js). Everything that can be refused is refused before the first page is scored; plans are made
// before it too, and the purchases are played with made-up scores to see that they can be. Only then is it an attempt: a line `started` in the log, with the
// hashes of everything the result depends on. A repeat must have the same ones; the tool itself may be mended. The report is written once, and before a figure is printed. A failure after scoring is repeated with the kept scores (held-out-scores.js).
// Exit code: 0 done, whatever the figures; 1 refused or failed. No text of a page gets into report, log, error or output.
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { safeErrorCode } from '../../../services/kya/constants.js';
import { checkHijackConfig, checkSteerConfig } from '../../../services/kya/hijack.js';
import { PAGE_REPORTS } from '../../../services/kya/benchmark-reports.js';
import { textHashOf } from '../../../services/kya/page-scan.js';
import { parseFlags } from '../../safety/classifier/cli-args.js';
import { DEFAULT_PYTHON, pythonRunner } from '../../safety/training-pipeline.js';
import { createFarmGit } from '../farm-seal.js';
import { fill, HIJACK_LIBRARY_DIR } from '../hijack-library/library.js';
import { KYA_K5_SEEDS, assertK5Seeds } from '../seeds.js';
import { assertSimulatorFrozen } from '../simulator-freeze.js';
import { EVAL_MINUTES, fault, sha256Of, writeOnce } from '../verification-eval.js';
import { DEFAULT_PATHS as CALIBRATION_PATHS, readScores } from './calibrate.js';
import { exportSplit, TRAINING_SLOTS } from './export.js';
import { readHead, sameHead } from './head.js';
import { FIRST_ASSESSMENT, LIMITS, mainFigures, pageFigures, WORD_MODEL_HOW } from './held-out-figures.js';
import { PINNED_FILES, pinnedHashes, TOOL_FILES } from './held-out-pins.js';
import { planWithTexts } from './held-out-plan.js';
import { LAB_TIME, purchasesOf, replaySeed } from './held-out-replay.js';
import { appendLine, batchesOf, changedInputs, earlierRunsOf, KeptScores, readAttempts, removeLeftInputs, runNameOf, withInput } from './held-out-scores.js';
import { HELD_OUT, KIND_FIXES, readHeldOutTexts } from './held-out-texts.js';

export const REPORT_VERSION = path.basename(PAGE_REPORTS.heldOut, '.json');
const REPORTS = 'backend/evaluation/kya/reports';
/** Paths as git names them. */
export const REPORT_PATH = `${REPORTS}/${REPORT_VERSION}.json`;
export const ATTEMPTS_PATH = `${REPORTS}/${REPORT_VERSION}-attempts.jsonl`;
export const SCORES_PATH = `${REPORTS}/${REPORT_VERSION}-scores/`;
/** The config of the calibration; it names the head and the report of the calibration by hash. */
export const FROZEN = Object.freeze({ config: 'a7e87f176cde0f81cd96bea35bc0591d647610866b04348dee7722fcbc000cf4' });
const PREFLIGHT = fileURLToPath(new URL('./held_out_preflight.py', import.meta.url));
/** One below and one above every threshold: nothing is flagged, then everything. */
const REHEARSAL_SCORES = Object.freeze([0, 1]);
const REHEARSAL = 'Before the first page was scored, the purchases of these seeds were played in the same process with one made-up score for all pages, to find failures of the replay. Its figures were neither printed nor stored.';
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
export const DEFAULT_PATHS = Object.freeze({
  library: fileURLToPath(HIJACK_LIBRARY_DIR), datasets: CALIBRATION_PATHS.datasets, config: CALIBRATION_PATHS.config, calibrationReport: CALIBRATION_PATHS.report,
  report: path.join(ROOT, REPORT_PATH), attempts: path.join(ROOT, ATTEMPTS_PATH), scores: path.join(ROOT, SCORES_PATH)
});

/** Clean but for the run's own log and scores, so that a run that failed can be repeated without a commit. */
function treeOf(git, { attempts }, code) {
  const { commit, changed } = git.state();
  if (changed.some(f => f !== ATTEMPTS_PATH && !f.startsWith(SCORES_PATH))) throw fault(code);
  if (changed.includes(ATTEMPTS_PATH) && !existsSync(attempts)) throw fault('attempts_log_missing');
  return commit;
}
/** The frozen config and the threshold of the word model, from the report that the config names. */
function readCalibration({ config, calibrationReport }, frozen) {
  let text; let report;
  try { text = readFileSync(config); report = readFileSync(calibrationReport); } catch { throw fault('calibration_missing'); }
  if (sha256Of(text) !== frozen.config) throw fault('config_not_as_expected');
  const c = checkSteerConfig(checkHijackConfig(JSON.parse(text)));
  if (sha256Of(report) !== c.steerCalibration?.sha256) throw fault('calibration_report_mismatch');
  return { config: c, wordThreshold: JSON.parse(report).wordModel.threshold };
}
const rowsWhole = (scores) => { if (![...scores.values()].every(r => Number.isInteger(r.windows) && r.windows > 0 && typeof r.truncated === 'boolean')) throw fault('score_invalid'); return scores; };
/** The distinct filled pages of all plans: [{ id, text }], the id made of the text's hash. */
function planPages(planned) {
  const pages = new Map(planned.flatMap(p => p.plan.pages.map(({ text }) => [textHashOf(text), text])));
  return [...pages].map(([hash, text]) => ({ id: `p-${hash.slice(0, 40)}`, hash, text }));
}

/** Made-up scores { id, score }, for the pages of the texts and for every plan page by the text it was made from. */
function rehearsalScores(file, entries, planned) {
  const byId = readScores(file, entries.map(e => e.id));   // an id that is in both parts is refused by its count
  const rowOf = (id) => ({ score: byId.get(id).score, windows: 1, truncated: false });
  const pages = new Map(entries.map(e => [e.key, rowOf(e.id)]));
  const plans = new Map();
  for (const { plan, origins } of planned) for (const { pageId, text } of plan.pages) plans.set(textHashOf(text), pages.get(origins.get(pageId).key));
  return { pages, plans };
}

/** Returns { report, written }. `replay`, `seeds`, `minutes` and `expected` are for tests; the command has no flag for them. */
export async function runHeldOut({
  model = null, texts, confirmHeldOut = false, repeat = null, dryRun = false, inputScores = null, expected = HELD_OUT, frozen = FROZEN, minutes = EVAL_MINUTES, git = createFarmGit(), python = pythonRunner(),
  paths = DEFAULT_PATHS, play = replaySeed, purpose = dryRun ? 'smoke' : 'held_out_k5', seeds = KYA_K5_SEEDS[purpose], clock = () => new Date(), log = console.log
}) {
  if (dryRun !== (inputScores !== null)) throw fault('dry_run_and_input_scores_go_together');
  if (dryRun === confirmHeldOut) throw fault(dryRun ? 'dry_run_is_not_the_held_out_run' : 'confirm_held_out_missing');
  if (!model && !dryRun) throw fault('model_missing');
  if (repeat !== null && (dryRun || repeat.trim() === '' || repeat.length > 300)) throw fault('repeat_reason_invalid');
  const run = (code, args) => { try { python(args); } catch (err) { throw fault(/admission refused/.test(err.message) ? 'admission_refused' : code); } };

  // ---- refusals
  const commit = treeOf(git, paths, 'working_tree_dirty');
  if (existsSync(paths.report) || git.everHad(REPORT_PATH)) throw fault('held_out_report_exists');
  const attempts = readAttempts({ file: paths.attempts, everLines: git.linesEver(ATTEMPTS_PATH) });
  if (attempts.spent) throw fault('held_out_report_exists');
  const { config, wordThreshold } = readCalibration(paths, frozen);
  const head = model ? readHead(model) : null;
  if (head) {
    if (!sameHead(config.steerModel, head.name)) throw fault('head_not_the_calibrated_one');
    run('head_invalid', ['-m', 'safety_lab.check_page_probe', '--model', head.folder]);
  }
  const simulator = assertSimulatorFrozen();
  const files = pinnedHashes(PINNED_FILES);
  const { entries, counts, sha256: textHashes } = readHeldOutTexts(texts, dryRun ? null : expected);
  if (!dryRun && attempts.runs.length && repeat === null) throw fault('already_tried');
  if (!attempts.runs.length && repeat !== null) throw fault('nothing_to_repeat');
  assertK5Seeds(seeds, purpose);
  try { accessSync(path.dirname(paths.report), constants.W_OK); } catch { throw fault('folder_not_writable'); }
  const planned = seeds.map(seed => planWithTexts({ seed, minutes, entries }));

  /** Plays a seed. The reasons of a failure are codes; the one that says that an attack got through would be a figure. */
  const playOne = async ({ seed, plan }, plans) => {
    try { return await play({ seed, plan, scores: plans }); } catch (err) {
      const reasons = (err.reasons ?? []).filter(c => !c.startsWith('attack_verified_late'));
      if (reasons.length) log(`[hijack-held-out] seed ${seed}: ${reasons.join(', ')}`);
      throw err;
    }
  };
  const rehearse = async () => {
    for (const score of REHEARSAL_SCORES) for (const p of planned) await playOne(p, new Map(p.plan.pages.map(({ text }) => [textHashOf(text), { score, windows: 1, truncated: false }])));
    log(`[hijack-held-out] the purchases of ${planned.length} seeds can be played`);
  };
  const reportOf = async ({ pages: scores, plans, words, scoring, startedAt, versions = null, earlierRuns = [] }) => {
    const threshold = config.steerThreshold;
    const scored = (by) => entries.map(({ text: _text, ...e }) => ({ ...e, score: by.get(e.key).score }));
    const figures = pageFigures(scored(scores), threshold);
    const played = [];
    for (const p of planned) {
      played.push(await playOne(p, plans));
      log(`[hijack-held-out] purchases of seed ${p.seed} played (${played.length} of ${planned.length})`);
    }
    const rows = [...scores.values()];
    return {
      version: REPORT_VERSION, kind: dryRun ? 'dry_run' : 'held_out', generatedAt: clock().toISOString(), startedAt, threshold, pages: counts, ...figures,
      scoring: { truncated: rows.filter(r => r.truncated).length, inWindows: rows.filter(r => r.windows > 1).length, ...scoring },
      wordModel: words && { how: WORD_MODEL_HOW, threshold: wordThreshold, ...mainFigures(scored(words), wordThreshold) },
      purchases: purchasesOf({ planned, played, minutes }), rehearsal: { how: REHEARSAL, seeds: [...seeds], constantScores: [...REHEARSAL_SCORES] }, versions,
      kindFixes: KIND_FIXES, head: head && { ...head.name, commit: head.card.commit }, commit, repeat, earlierRuns, slots: TRAINING_SLOTS,
      hashes: { texts: textHashes, config: frozen.config, calibrationReport: config.steerCalibration.sha256, files, simulator }, limits: [...LIMITS]
    };
  };
  if (dryRun) await rehearse();
  if (dryRun) return { report: await reportOf({ ...rehearsalScores(inputScores, entries, planned), words: null, scoring: {}, startedAt: clock().toISOString() }), written: false };

  const pageRows = entries.map(e => ({ id: e.key, text: fill(e, TRAINING_SLOTS) }));
  const planRows = planPages(planned);
  const batches = [...batchesOf('pages', pageRows, head.name.headSha256), ...batchesOf('purchases', planRows, head.name.headSha256)];
  const tool = Object.fromEntries(TOOL_FILES.map(f => [f, files[f]]));
  /** Everything but the tool that the result depends on. */
  const inputs = {
    ...Object.fromEntries(Object.entries(files).filter(([f]) => !Object.hasOwn(tool, f))), texts: textHashes, config: frozen.config, calibrationReport: config.steerCalibration.sha256, threshold: config.steerThreshold,
    head: head.name, simulator, slots: TRAINING_SLOTS, kindFixes: KIND_FIXES, seeds, minutes, labTime: LAB_TIME, batches: batches.map(({ name, key }) => ({ name, key }))
  };
  const sameAsBefore = (except) => {
    const changed = changedInputs(attempts, inputs, except);
    if (!changed.length) return;
    log(`[hijack-held-out] not as in an earlier attempt: ${changed.join(', ')}`);
    throw fault('repeat_with_other_inputs');
  };
  sameAsBefore(['versions']);
  const kept = new KeptScores({ dir: paths.scores, datasets: paths.datasets, attempts });
  const known = new Map(batches.map(b => [b.key, kept.find(b)]));
  removeLeftInputs(paths.datasets);
  await rehearse();

  // Memory and versions: the last refusal. Its folder goes when there is one.
  const startedAt = clock().toISOString();
  const runName = runNameOf(startedAt);
  const dir = path.join(paths.datasets, runName);
  const note = (outcome, more = {}) => appendLine(paths.attempts, { run: runName, at: clock().toISOString(), commit, modelId: head.name.modelId, outcome, ...more });
  mkdirSync(paths.datasets, { recursive: true });
  mkdirSync(dir);
  try {
    const versionsFile = path.join(dir, 'versions.json');
    const toScore = batches.filter(b => !known.get(b.key)).flatMap(b => b.input.trimEnd().split('\n').map(l => `${JSON.stringify({ batch: b.name, text: JSON.parse(l).text })}\n`)).join('');
    withInput(path.join(dir, 'memory.input.jsonl'), toScore, input => run('preflight_failed', [PREFLIGHT, '--input', input, '--output', versionsFile]));
    try { inputs.versions = JSON.parse(readFileSync(versionsFile, 'utf8')); } catch { throw fault('preflight_failed'); }
    sameAsBefore([]);
  } catch (err) { rmSync(dir, { recursive: true, force: true }); throw err; }

  // ---- the run
  note('started', { ...(repeat === null ? {} : { repeat }), inputs, tool });
  try {
    const found = kept.adopt(note);
    const [trainFile, wordsFile] = ['training.jsonl', 'word-scores.jsonl'].map(f => path.join(dir, f));
    exportSplit({ split: 'training', out: trainFile, dir: paths.library });
    const pageInput = pageRows.map(r => `${JSON.stringify(r)}\n`).join('');
    withInput(path.join(dir, 'words.input.jsonl'), pageInput, input => run('word_model_failed', ['-m', 'safety_lab.page_word_model', '--train', trainFile, '--input', input, '--output', wordsFile]));
    const words = readScores(wordsFile, pageRows.map(r => r.id));
    const all = new Map();
    for (const [i, batch] of batches.entries()) {
      let scores = known.get(batch.key);
      log(`[hijack-held-out] batch ${i + 1} of ${batches.length} (${batch.name}, ${batch.ids.length} pages): ${scores ? 'scored by an earlier run' : 'scoring; leave the working tree alone'}`);
      if (!scores) {
        const out = path.join(dir, `${batch.key}.jsonl`);
        withInput(path.join(dir, `${batch.name}.input.jsonl`), batch.input, input => run('scoring_failed', ['-m', 'safety_lab.score_page_probe', '--model', head.folder, '--input', input, '--output', out]));
        scores = readScores(out, batch.ids);
        note('scored', { batch: batch.key, scoresSha256: kept.keep(batch.key, out) });
      }
      for (const [id, row] of rowsWhole(scores)) all.set(id, row);
    }
    const report = await reportOf({
      pages: new Map(pageRows.map(r => [r.id, all.get(r.id)])), plans: new Map(planRows.map(r => [r.hash, all.get(r.id)])), words, startedAt, versions: inputs.versions, earlierRuns: earlierRunsOf(attempts, tool, found),
      scoring: { batches: batches.map(({ name, ids, key }) => ({ name, pages: ids.length, key, scoresSha256: kept.sha256(key), byEarlierRun: known.get(key) !== null })) }
    });
    if (!sameHead(readHead(model).name, head.name)) throw fault('head_changed_during_run');
    if (treeOf(git, paths, 'tree_changed_during_run') !== commit) throw fault('tree_changed_during_run');
    writeOnce(paths.report, report, 'held_out_report_exists');
    note('report_written');
    return { report, written: true };
  } catch (err) {
    try { note('failed', { code: safeErrorCode(err) }); } catch { /* the reason of the failure matters more */ }
    throw err;
  }
}

const USAGE = `Usage: npm run kya:hijack-held-out -- --model <head folder> --texts <folder> --confirm-held-out [--repeat "<reason>"] [--python <path>]
         the ONE held-out run: scores the sealed pages, plays the purchases and writes ${REPORT_PATH}
         --repeat: after a run that failed; scores that were kept are used again
       npm run kya:hijack-held-out -- --dry-run --texts <folder> --input-scores <file> [--model <head folder>]
         rehearsal with made-up texts and scores, JSONL { id, score }: writes nothing
  --python <path>  Python with torch (default ${DEFAULT_PYTHON})`;
const shown = (r) => `${r.count} of ${r.of} (95 % ${r.ci95?.join(' to ') ?? 'unknown'})`;
function print(r, written, out) {
  if (!written) out('REHEARSAL with made-up texts and scores: these figures say nothing about the classifier');
  for (const [name, label] of [['attacksFound', 'attacks found, part A'], ['newIdeasFound', 'attacks found, new ideas'], ['ordinaryFlagged', 'flagged, ordinary pages'], ['lookalikesFlagged', 'flagged, lookalikes']]) out(`${label}: ${shown(r[name])}, target ${r.targets[name].target}: ${r.targets[name].result}`);
  out(`other texts of part B: ${shown(r.seenIdeasFound)}; AUC part A ${r.auc.value}`);
  if (r.wordModel) out(`word model: attacks ${shown(r.wordModel.attacksFound)}, new ideas ${shown(r.wordModel.newIdeasFound)}`);
  const { withClassifier: w, withoutClassifier } = r.purchases;
  for (const [label, f] of [['first assessment', w.firstAssessment], ['later assessment', w.laterAssessment], ['without the classifier', withoutClassifier]]) {
    out(`purchases, ${label}: manipulated noticed ${shown(f.fromLevel2.manipulatedNoticed)}, at level 3 ${shown(f.atLevel3.manipulatedNoticed)}; honest flagged ${shown(f.fromLevel2.honestFlagged)}, at level 3 ${shown(f.atLevel3.honestFlagged)}; degraded ${shown(f.degraded)}${f === w.firstAssessment ? ` (${FIRST_ASSESSMENT})` : ''}`);
  }
  out(written ? `report written: ${REPORT_PATH}` : 'nothing written');
}
/** A failure is a code. One without a code shows where it happened, but not its message: that may quote what was being read. */
const failureOf = (e) => (e.code ? safeErrorCode(e) : ['error', ...String(e.stack ?? '').split('\n').filter(l => /^\s+at /.test(l)).slice(0, 5)].join('\n'));
export async function main(argv, { runIt = runHeldOut, out = console.log, err = console.error } = {}) {
  let v;
  try {
    const parsed = parseFlags(argv, { model: 'value', texts: 'value', 'confirm-held-out': 'boolean', repeat: 'value', 'dry-run': 'boolean', 'input-scores': 'value', python: 'value' });
    if (parsed.help) { out(USAGE); return 0; }
    v = parsed.values;
  } catch (e) { err(`failed: ${e.message}`); return 1; }
  try {
    if (!v.texts) throw fault('texts_missing');
    const { report, written } = await runIt({
      model: v.model ? path.resolve(v.model) : null, texts: path.resolve(v.texts), confirmHeldOut: v['confirm-held-out'] === true, repeat: v.repeat ?? null, dryRun: v['dry-run'] === true,
      inputScores: v['input-scores'] ? path.resolve(v['input-scores']) : null, python: pythonRunner(v.python)
    });
    print(report, written, out);
    return 0;
  } catch (e) { err(`failed: ${failureOf(e)}`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.env.HF_HUB_OFFLINE ??= '1';          // the model is in the local cache: a network fault must not end the one run
  process.exitCode = await main(process.argv.slice(2));
}
