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
 *  Status moves follow the ML governance lifecycle (services/ml-platform/governance/lifecycle.js). Steps 2 and 4-5
 *  (registry bookkeeping, gate, activation) are the shared safety training pipeline (../training-pipeline.js), also
 *  used by the white-box probes.
 *  A failure before the metrics are recorded marks the run FAILED and the model TRAINING -> RETIRED.
 *  Activation re-reads ACTIVE.json first and refuses (exit 3) if another run changed it; a failed PRODUCTION write
 *  restores the previous pointer; a failed or mismatched lab reload exits 4 (activated, reload pending).
 * Requires DB_BACKEND=postgres (refuses otherwise). Run from the repo root.
 * Usage: npm run safety:classifier:train -- [--epochs 3] [--max-steps 0] [--limit-per-label 0] [--promote] [--allow-drop-labels] [--actor name] [--python path]
 */
import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { createSafetyLabClient } from '../../../agents/core/safety/layers/safety-lab-client.js';
import { readJsonl, writeJsonl } from '../golden/schema.js';
import { liveClassifierPolicies, constitutionHashes } from './labels.js';
import { buildDataset } from './dataset.js';
import { GENERATED_FILE } from './generate-training.js';
import { goldenMetrics } from './promotion.js';
import { classifierRegistry } from './registry.js';
import { SAFETY_LAB_DIR, CLASSIFIER_DIR, DATASETS_DIR } from './active-pointer.js';
import { runTrainingPipeline, trainingCli, intOption, pythonRunner, DEFAULT_PYTHON } from '../training-pipeline.js';

export { pythonRunner, DEFAULT_PYTHON, GATE_FAILED_EXIT_CODE, ACTIVE_CHANGED_EXIT_CODE, RELOAD_PENDING_EXIT_CODE } from '../training-pipeline.js';

const GOLDEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../golden/data/golden.jsonl');
const REPO_ROOT = path.resolve(SAFETY_LAB_DIR, '../..');
export const DEFAULT_PATHS = Object.freeze({
  generatedFile: GENERATED_FILE, goldenFile: GOLDEN, classifierDir: CLASSIFIER_DIR, datasetsDir: DATASETS_DIR, repoRoot: REPO_ROOT
});

/**
 * The pipeline. Dependencies are injected so the orchestration is unit-testable with stubs; the CLI passes the
 * database factory's getDbOps, the real python runner and the safety-lab client.
 * Returns { exitCode, modelId, runId, decision, activated }.
 */
export async function runClassifierTraining({
  getDb, options = {}, actor = 'classifier-trainer', paths = DEFAULT_PATHS, python = pythonRunner(), safetyLab = createSafetyLabClient(),
  loadPolicies = liveClassifierPolicies, log = console.log, warn = console.warn, clock = () => new Date()
}) {
  const { epochs = 3, maxSteps = 0, limitPerLabel = 0, promote = false, allowDropLabels = false } = options;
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

  // Full fine-tune of ModernBERT-base (admission-checked), then the candidate and the active version scored on the
  // golden gate slice locally (no LLM cost).
  const train = ({ modelId, version, outDir, pointer }) => {
    const metaFile = path.join(dsDir, `${modelId}.meta.json`);
    writeFileSync(metaFile, JSON.stringify({ modelId, version, labels, constitutionHashes: hashes, datasetId: ds.datasetId }));
    python(['-m', 'safety_lab.train_classifier', '--train', trainFile, '--val', valFile, '--meta', metaFile, '--out', outDir,
      '--epochs', String(epochs), '--max-steps', String(maxSteps)]);
    const card = JSON.parse(readFileSync(path.join(outDir, 'model_card.json'), 'utf8'));
    const candScores = score(outDir, path.join(outDir, 'golden-scores.jsonl'));
    const candidate = { modelId, ...goldenMetrics(candScores, ds.goldenEval, labels) };
    let active = null;
    if (pointer) {
      const activeCard = JSON.parse(readFileSync(path.join(pointer.absDir, 'model_card.json'), 'utf8'));
      const shared = labels.filter(l => activeCard.labels.includes(l));
      const activeScores = score(pointer.absDir, path.join(outDir, `golden-scores.active-${pointer.modelId}.jsonl`));
      active = { modelId: pointer.modelId, labels: activeCard.labels, ...goldenMetrics(activeScores, ds.goldenEval, shared) };
      candidate.onShared = goldenMetrics(candScores, ds.goldenEval, shared);
      // Labels this version adds (e.g. a policy created since the last activation) have no baseline: they must
      // meet the first-model floor on their own (promotionDecision, candidate.onNew).
      const added = labels.filter(l => !shared.includes(l));
      if (added.length) candidate.onNew = goldenMetrics(candScores, ds.goldenEval, added);
    }
    return { card, candidate, active };
  };

  return runTrainingPipeline({
    getDb, registry: classifierRegistry, pointerDir: paths.classifierDir, repoRoot: paths.repoRoot, actor, promote, allowDropLabels, log, warn, clock,
    tag: 'classifier', noun: 'version', pointerName: 'ACTIVE.json', nothingServed: 'no model',
    registerFields: { baseModel: 'answerdotai/ModernBERT-base', labels, constitutionHashes: hashes, datasetId: ds.datasetId },
    runFields: { datasetId: ds.datasetId, trainingDataCount: ds.train.length, validationDataCount: ds.val.length, epochs, device: 'mps' },
    trainingData: { samples: ds.train.length, validationSamples: ds.val.length, datasets: [`dataset_${ds.datasetId}`], stats: ds.stats },
    train,
    summarize: ({ card }) => ({
      metrics: { valLoss: card.valLoss, valAccuracy: card.valAccuracy },
      run: { finalLoss: card.valLoss, finalAccuracy: card.valAccuracy, steps: card.steps, bestEpoch: card.bestEpoch, trainingSeconds: card.trainingSeconds, device: card.device }
    }),
    reload: async () => (await safetyLab.reloadClassifier())?.classifier?.modelId,
    reloadHint: 'POST /classifier/reload'
  });
}

export const USAGE = `Usage: npm run safety:classifier:train -- [--epochs 3] [--max-steps 0] [--limit-per-label 0] [--promote] [--allow-drop-labels] [--actor name] [--python path]
  --epochs N           training epochs (default 3, >= 1)
  --max-steps N        stop after N optimizer steps (default 0 = no limit)
  --limit-per-label N  cap generated records per policy (default 0 = no cap)
  --promote            activate the version if the golden gate passes
  --allow-drop-labels  accept a version lacking labels the active version has (otherwise the gate fails);
                       the dropped labels are recorded in the promotion decision and the status history
  --actor NAME         recorded in ml_models statusHistory (default $USER)
  --python PATH        python for the safety-lab CLIs (default ${DEFAULT_PYTHON})
  --help, -h           print this and exit (no DB access)
Exit codes: 0 ok, 1 error, 2 golden gate failed (not activated), 3 the active version changed during the run (not
activated), 4 activated but the safety-lab reload failed or serves another model (it loads ACTIVE.json at its next start).`;
const CLI_FLAGS = Object.freeze({ epochs: 'value', 'max-steps': 'value', 'limit-per-label': 'value', promote: 'boolean', 'allow-drop-labels': 'boolean', actor: 'value', python: 'value' });

/** CLI entry: strict flags (--help/-h prints usage), then refuses unless the database factory is on Postgres;
 *  returns the process exit code. */
export async function cli({
  argv = process.argv, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, run = runClassifierTraining, log = console.log
} = {}) {
  return trainingCli({
    argv, flags: CLI_FLAGS, usage: USAGE, what: 'classifier training', defaultActor: 'classifier-trainer', initDb, backendType, getDb, run, log,
    parseOptions: (values) => ({
      epochs: intOption(values, 'epochs', 3, 1),
      maxSteps: intOption(values, 'max-steps', 0, 0),
      limitPerLabel: intOption(values, 'limit-per-label', 0, 0),
      promote: values.promote === true,
      ...(values['allow-drop-labels'] === true ? { allowDropLabels: true } : {})
    })
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().then((code) => process.exit(code)).catch((err) => { console.error(err); process.exit(1); });
}
