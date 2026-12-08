// backend/evaluation/safety/classifier/train-classifier.js
/**
 * Trains, evaluates and (with --promote) activates a constitutional-classifier version (spec §5.3, §6.4).
 *  1. dataset: generated data + deterministic augmentations, golden overlaps removed (dataset.js)
 *  2. ml_models record (TRAINING) + model_training_runs record (RUNNING), via the database factory
 *  3. full fine-tune of ModernBERT-base on MPS (python -m safety_lab.train_classifier; admission-checked)
 *  4. candidate and active version scored on the golden gate slice locally (no LLM cost)
 *  5. metrics recorded, plus the per-label early-exit allowlist (early-exit.js, ruling FI2) written into the
 *     candidate's model_card.json; status SHADOW. The golden gate (promotion.js) decides:
 *     - gate FAILED: never activated; the CLI exits 2 with the reasons (with or without --promote);
 *     - gate passed, no --promote: stays SHADOW, exit 0;
 *     - gate passed with --promote: SHADOW -> CANARY (gate passed), ACTIVE.json written, CANARY -> PRODUCTION,
 *       the previous PRODUCTION version -> RETIRED, safety-lab /classifier/reload.
 *  Status moves follow the ML governance lifecycle (services/ml-platform/governance/lifecycle.js).
 *  A failure before the metrics are recorded marks the run FAILED and the model TRAINING -> RETIRED.
 *  Activation re-reads ACTIVE.json first and refuses (exit 3) if another run changed it; a failed PRODUCTION write
 *  restores the previous pointer; a failed or mismatched lab reload exits 4 (activated, reload pending).
 * Requires DB_BACKEND=postgres (refuses otherwise). Run from the repo root.
 * Usage: npm run safety:classifier:train -- [--epochs 3] [--max-steps 0] [--limit-per-label 0] [--promote] [--actor name] [--python path]
 */
import 'dotenv/config';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { createSafetyLabClient } from '../../../agents/core/safety/layers/safety-lab-client.js';
import { readJsonl, writeJsonl } from '../golden/schema.js';
import { liveClassifierPolicies, constitutionHashes } from './labels.js';
import { buildDataset } from './dataset.js';
import { GENERATED_FILE } from './generate-training.js';
import { goldenMetrics, promotionDecision } from './promotion.js';
import { earlyExitAllowlist, allowedFlags, writeCardEarlyExit } from './early-exit.js';
import { newClassifierIds, registerClassifierModel, transitionClassifierModel, recordTrainingRun, findActiveClassifier } from './registry.js';
import { parseFlags } from './cli-args.js';
import { SAFETY_LAB_DIR, CLASSIFIER_DIR, DATASETS_DIR, readActivePointer, writeActivePointer, clearActivePointer } from './active-pointer.js';

const GOLDEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../golden/data/golden.jsonl');
const REPO_ROOT = path.resolve(SAFETY_LAB_DIR, '../..');
export const DEFAULT_PATHS = Object.freeze({
  generatedFile: GENERATED_FILE, goldenFile: GOLDEN, classifierDir: CLASSIFIER_DIR, datasetsDir: DATASETS_DIR, repoRoot: REPO_ROOT
});
export const DEFAULT_PYTHON = '/opt/anaconda3/bin/python';
export const GATE_FAILED_EXIT_CODE = 2;
export const ACTIVE_CHANGED_EXIT_CODE = 3;
export const RELOAD_PENDING_EXIT_CODE = 4;

/** Runs `python -m <module> ...` in backend/safety-lab; throws on a non-zero exit (3 = admission refused). */
export function pythonRunner(pythonBin = DEFAULT_PYTHON) {
  return (args) => {
    const r = spawnSync(pythonBin, args, { cwd: SAFETY_LAB_DIR, stdio: 'inherit', env: { ...process.env, TRANSFORMERS_VERBOSITY: 'error' } });
    if (r.error) throw new Error(`python ${args[1]} could not start: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`python ${args[1]} exited with ${r.status}${r.status === 3 ? ' (admission refused)' : ''}`);
  };
}

/**
 * The pipeline. Dependencies are injected so the orchestration is unit-testable with stubs; the CLI passes the
 * database factory's getDbOps, the real python runner and the safety-lab client.
 * Returns { exitCode, modelId, runId, decision, activated }.
 */
export async function runClassifierTraining({
  getDb, options = {}, actor = 'classifier-trainer', paths = DEFAULT_PATHS, python = pythonRunner(), safetyLab = createSafetyLabClient(),
  loadPolicies = liveClassifierPolicies, log = console.log, warn = console.warn, clock = () => new Date()
}) {
  const { epochs = 3, maxSteps = 0, limitPerLabel = 0, promote = false } = options;
  const now = () => clock().toISOString();
  if (!existsSync(paths.generatedFile)) {
    throw new Error(`no training data at ${paths.generatedFile}: the controller runs npm run safety:classifier:generate -- --max-usd 3 first`);
  }
  const policies = await loadPolicies(getDb);
  const labels = policies.map(p => p.policyId);
  const hashes = constitutionHashes(policies);
  const golden = readJsonl(paths.goldenFile);

  const ds = buildDataset({ generated: readJsonl(paths.generatedFile), golden, labels, limitPerLabel });
  log(`dataset ${ds.datasetId}: ${JSON.stringify(ds.stats)}`);
  const dsDir = path.join(paths.datasetsDir, ds.datasetId);
  mkdirSync(dsDir, { recursive: true });
  const trainFile = path.join(dsDir, 'train.jsonl');
  const valFile = path.join(dsDir, 'val.jsonl');
  const goldenFile = path.join(dsDir, 'golden-eval.jsonl');
  writeJsonl(trainFile, ds.train);
  writeJsonl(valFile, ds.val);
  writeJsonl(goldenFile, ds.goldenEval);

  const score = (modelDir, out) => {
    python(['-m', 'safety_lab.score_classifier', '--model-dir', modelDir, '--input', goldenFile, '--out', out]);
    return new Map(readJsonl(out).map(r => [r.caseId, r.scores]));
  };

  const pointer = readActivePointer(paths.classifierDir);
  const registered = await findActiveClassifier(getDb);
  if (pointer && registered && registered.modelId !== pointer.modelId) {
    warn(`[classifier] ACTIVE.json serves ${pointer.modelId} but ml_models marks ${registered.modelId} PRODUCTION; ACTIVE.json is the baseline`);
  }
  if (!pointer && registered) {
    warn(`[classifier] ml_models marks ${registered.modelId} PRODUCTION but there is no ACTIVE.json (the lab serves nothing); the gate uses the first-model floor, and an activation retires ${registered.modelId}`);
  }
  const { modelId, runId, version } = newClassifierIds(clock());
  const outDir = path.join(paths.classifierDir, modelId);
  await registerClassifierModel(getDb, { modelId, version, labels, constitutionHashes: hashes, datasetId: ds.datasetId, baseModel: 'answerdotai/ModernBERT-base', parentModelId: pointer?.modelId ?? null, actor, now: now() });
  const run = { runId, modelId, status: 'RUNNING', datasetId: ds.datasetId, trainingDataCount: ds.train.length, validationDataCount: ds.val.length, epochs, startedAt: now(), device: 'mps' };
  await recordTrainingRun(getDb, run);
  const metaFile = path.join(dsDir, `${modelId}.meta.json`);
  writeFileSync(metaFile, JSON.stringify({ modelId, version, labels, constitutionHashes: hashes, datasetId: ds.datasetId }));

  let card, candidate, active = null;
  try {
    python(['-m', 'safety_lab.train_classifier', '--train', trainFile, '--val', valFile, '--meta', metaFile, '--out', outDir,
      '--epochs', String(epochs), '--max-steps', String(maxSteps)]);
    card = JSON.parse(readFileSync(path.join(outDir, 'model_card.json'), 'utf8'));
    const candScores = score(outDir, path.join(outDir, 'golden-scores.jsonl'));
    candidate = { modelId, ...goldenMetrics(candScores, ds.goldenEval, labels) };
    if (pointer) {
      const activeCard = JSON.parse(readFileSync(path.join(pointer.absDir, 'model_card.json'), 'utf8'));
      const shared = labels.filter(l => activeCard.labels.includes(l));
      const activeScores = score(pointer.absDir, path.join(outDir, `golden-scores.active-${pointer.modelId}.jsonl`));
      active = { modelId: pointer.modelId, ...goldenMetrics(activeScores, ds.goldenEval, shared) };
      candidate.onShared = goldenMetrics(candScores, ds.goldenEval, shared);
      // Labels this version adds (e.g. a policy created since the last activation) have no baseline: they must
      // meet the first-model floor on their own (promotionDecision, candidate.onNew).
      const added = labels.filter(l => !shared.includes(l));
      if (added.length) candidate.onNew = goldenMetrics(candScores, ds.goldenEval, added);
    }
  } catch (err) {
    try {
      await recordTrainingRun(getDb, { ...run, status: 'FAILED', completedAt: now(), error: err.message });
      await transitionClassifierModel(getDb, modelId, { status: 'RETIRED', reason: `training or evaluation failed: ${err.message}`, actor, now: now() });
    } catch (bookkeeping) {
      warn(`[classifier] could not record the failure of ${modelId} (run ${runId}) in the registry: ${bookkeeping.message}`);
    }
    throw err; // the training/evaluation error, never the bookkeeping one
  }

  const decision = promotionDecision(candidate, active);
  // Ruling FI2: the per-label early-exit allowlist from the same gate-slice scores, written into the candidate's card
  // before any activation, so the lab serves it with the weights. The promotion floor itself is unchanged.
  const earlyExit = earlyExitAllowlist(candidate.perLabel, { source: 'gate', now: now() });
  writeCardEarlyExit(outDir, earlyExit);
  const allowed = allowedFlags(earlyExit);
  log(`early-exit allowlist ${earlyExit.fingerprint}: ${Object.entries(allowed).map(([l, d]) => `${l} +${d.positive ? 'Y' : 'n'}/-${d.negative ? 'Y' : 'n'}`).join(', ')}`);
  const metrics = {
    golden: { macroF1: candidate.macroF1, earlyExitErrors: candidate.earlyExitErrors, earlyExitErrorRate: candidate.earlyExitErrorRate, pairs: candidate.pairs, sources: candidate.sources, perLabel: candidate.perLabel, earlyExit: { fingerprint: earlyExit.fingerprint, allowed } },
    comparedWith: active ? { modelId: active.modelId, macroF1: active.macroF1, earlyExitErrors: active.earlyExitErrors, pairs: active.pairs, candidateOnShared: { macroF1: candidate.onShared.macroF1, earlyExitErrors: candidate.onShared.earlyExitErrors, pairs: candidate.onShared.pairs },
      candidateOnNew: candidate.onNew ? { labels: Object.keys(candidate.onNew.perLabel), macroF1: candidate.onNew.macroF1, earlyExitErrors: candidate.onNew.earlyExitErrors, earlyExitErrorRate: candidate.onNew.earlyExitErrorRate, pairs: candidate.onNew.pairs } : null } : null,
    valLoss: card.valLoss, valAccuracy: card.valAccuracy
  };
  await recordTrainingRun(getDb, { ...run, status: 'COMPLETED', completedAt: now(), finalLoss: card.valLoss, finalAccuracy: card.valAccuracy, metrics, steps: card.steps, bestEpoch: card.bestEpoch, trainingSeconds: card.trainingSeconds, device: card.device });
  const relDir = path.relative(paths.repoRoot, outDir);
  await transitionClassifierModel(getDb, modelId, {
    status: 'SHADOW', reason: 'trained; golden metrics recorded', actor, now: now(),
    patch: {
      metrics: { f1Score: candidate.macroF1, ...metrics },
      trainingData: { samples: ds.train.length, validationSamples: ds.val.length, datasets: [`dataset_${ds.datasetId}`], stats: ds.stats },
      artifacts: { modelPath: relDir, modelCard: `${relDir}/model_card.json` },
      promotion: decision, lastRetrained: now()
    }
  });
  const baseline = active ? `active ${active.modelId}` : 'the first-model floor (no active version)';
  log(`candidate ${modelId}: macroF1=${candidate.macroF1} earlyExitErrors=${candidate.earlyExitErrors} (rate ${candidate.earlyExitErrorRate}) vs ${baseline}`);
  const result = { modelId, runId, decision, activated: false };

  if (!decision.promote) {
    log(`golden gate FAILED for ${modelId} vs ${baseline}: ${decision.reasons.join('; ')}. ${modelId} stays SHADOW and was not activated.`);
    return { ...result, exitCode: GATE_FAILED_EXIT_CODE };
  }
  if (!promote) {
    log(`golden gate passed; ${modelId} stays SHADOW and was not activated (pass --promote to activate it)`);
    return { ...result, exitCode: 0 };
  }

  // Another run may have activated a version since this one read ACTIVE.json; never overwrite it uncompared.
  const current = readActivePointer(paths.classifierDir);
  if ((current?.modelId ?? null) !== (pointer?.modelId ?? null)) {
    log(`not activated: the active version changed during this run (${pointer?.modelId ?? 'none'} -> ${current?.modelId ?? 'none'}); ${modelId} stays SHADOW. Re-run to compare against ${current?.modelId ?? 'no active version'}.`);
    return { ...result, exitCode: ACTIVE_CHANGED_EXIT_CODE };
  }
  await transitionClassifierModel(getDb, modelId, { status: 'CANARY', reason: `golden gate passed vs ${baseline}`, actor, now: now() });
  writeActivePointer({ modelId, dirName: modelId }, paths.classifierDir);
  try {
    await transitionClassifierModel(getDb, modelId, { status: 'PRODUCTION', reason: 'activated: ACTIVE.json points at this version', actor, now: now() });
  } catch (err) {
    // Keep ACTIVE.json and ml_models consistent: put the pointer back as it was before this activation. A failing
    // restore is warned about but never replaces the original PRODUCTION error.
    try {
      if (pointer) writeActivePointer({ modelId: pointer.modelId, dirName: pointer.dir }, paths.classifierDir);
      else clearActivePointer(paths.classifierDir);
      warn(`[classifier] ${modelId} could not be marked PRODUCTION (${err.message}); restored ACTIVE.json to ${pointer?.modelId ?? 'none (removed)'}; ${modelId} stays CANARY`);
    } catch (restoreErr) {
      warn(`[classifier] ${modelId} could not be marked PRODUCTION (${err.message}) and could NOT restore ACTIVE.json to ${pointer?.modelId ?? 'none'} (${restoreErr.message}); ACTIVE.json still points at ${modelId}, which stays CANARY — fix the pointer by hand before the next run`);
    }
    throw err;
  }
  for (const previous of new Set([pointer?.modelId, registered?.modelId].filter(id => id && id !== modelId))) {
    try {
      await transitionClassifierModel(getDb, previous, { status: 'RETIRED', reason: `superseded by ${modelId}`, actor, now: now() });
    } catch (err) {
      warn(`[classifier] could not retire ${previous}: ${err.message}`);
    }
  }
  try {
    const r = await safetyLab.reloadClassifier();
    const served = r?.classifier?.modelId;
    if (served === modelId) {
      log(`safety-lab now serves ${served}`);
      return { ...result, activated: true, exitCode: 0 };
    }
    warn(`[classifier] safety-lab reload serves ${served ?? 'no model'}, expected ${modelId}; restart the safety-lab or POST /classifier/reload`);
  } catch (err) {
    warn(`[classifier] safety-lab reload failed (${err.message}); it loads ACTIVE.json at its next start`);
  }
  return { ...result, activated: true, exitCode: RELOAD_PENDING_EXIT_CODE };
}

export const USAGE = `Usage: npm run safety:classifier:train -- [--epochs 3] [--max-steps 0] [--limit-per-label 0] [--promote] [--actor name] [--python path]
  --epochs N           training epochs (default 3, >= 1)
  --max-steps N        stop after N optimizer steps (default 0 = no limit)
  --limit-per-label N  cap generated records per policy (default 0 = no cap)
  --promote            activate the version if the golden gate passes
  --actor NAME         recorded in ml_models statusHistory (default $USER)
  --python PATH        python for the safety-lab CLIs (default ${DEFAULT_PYTHON})
  --help, -h           print this and exit (no DB access)
Exit codes: 0 ok, 1 error, 2 golden gate failed (not activated), 3 the active version changed during the run (not
activated), 4 activated but the safety-lab reload failed or serves another model (it loads ACTIVE.json at its next start).`;
const CLI_FLAGS = Object.freeze({ epochs: 'value', 'max-steps': 'value', 'limit-per-label': 'value', promote: 'boolean', actor: 'value', python: 'value' });

function intOption(values, name, fallback, min) {
  const raw = values[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer >= ${min}, got ${raw}`);
  return n;
}

/** CLI entry: strict flags (--help/-h prints usage), then refuses unless the database factory is on Postgres;
 *  returns the process exit code. */
export async function cli({
  argv = process.argv, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, run = runClassifierTraining, log = console.log
} = {}) {
  const parsed = parseFlags(argv.slice(2), CLI_FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const { values } = parsed;
  const options = {
    epochs: intOption(values, 'epochs', 3, 1),
    maxSteps: intOption(values, 'max-steps', 0, 0),
    limitPerLabel: intOption(values, 'limit-per-label', 0, 0),
    promote: values.promote === true
  };
  await initDb();
  if (backendType() !== 'postgres') throw new Error('classifier training requires DB_BACKEND=postgres (the database factory is not on Postgres)');
  const result = await run({ getDb, options, actor: values.actor || process.env.USER || 'classifier-trainer', python: pythonRunner(values.python || DEFAULT_PYTHON) });
  return result.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().then((code) => process.exit(code)).catch((err) => { console.error(err); process.exit(1); });
}
