// backend/evaluation/safety/training-pipeline.js
/**
 * Shared registry bookkeeping and activation for the safety model training CLIs: the constitutional classifier
 * (b3, classifier/train-classifier.js) and the white-box probe bundles (c1, whitebox/train-probes.js). Each CLI
 * builds its own dataset and runs its own Python trainer/scorer (the `train` step); everything around that is here,
 * once:
 *  1. baseline: the serving pointer (<dir>/ACTIVE.json) and the registry's PRODUCTION row, with a warning when they
 *     disagree or when the registry marks a PRODUCTION model that nothing serves
 *  2. ml_models record (TRAINING) + model_training_runs record (RUNNING), via the database factory (awaited db_ops)
 *  3. `train` (trains, scores the candidate and the active model on the golden gate slice). Any failure here marks
 *     the run FAILED and the model TRAINING -> RETIRED (so does a failure in the gate/allowlist/summary step), then rethrows the original error (never the bookkeeping one)
 *  4. golden gate (classifier/promotion.js; a candidate lacking a label the active model has fails unless
 *     --allow-drop-labels) + per-label early-exit allowlist (classifier/early-exit.js) written into
 *     the candidate's model_card.json; metrics recorded; status SHADOW
 *  5. gate FAILED: exit 2. Gate passed without --promote: stays SHADOW, exit 0. With --promote: refuses (exit 3) if
 *     the pointer changed during the run; SHADOW -> CANARY, pointer written, CANARY -> PRODUCTION (a failed write
 *     restores the previous pointer), the previous PRODUCTION model(s) -> RETIRED, lab reload (exit 4 when it fails
 *     or serves another model).
 * Status moves follow the ML governance lifecycle (services/ml-platform/governance/lifecycle.js) through the shared
 * registry (model-registry.js).
 */
import { spawnSync } from 'child_process';
import path from 'path';
import { promotionDecision } from './classifier/promotion.js';
import { earlyExitAllowlist, allowedFlags, writeCardEarlyExit } from './classifier/early-exit.js';
import { parseFlags } from './classifier/cli-args.js';
import { SAFETY_LAB_DIR, readActivePointer, writeActivePointer, clearActivePointer } from './classifier/active-pointer.js';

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

const DIRECTION_SIGN = Object.freeze({ positive: '+', negative: '-' });

/**
 * The shared pipeline. Model-specific parts are injected:
 *  - promote: activate when the gate passes (--promote); allowDropLabels: accept a candidate lacking labels the
 *    active model has (--allow-drop-labels; otherwise the gate fails)
 *  - registry: a createModelRegistry(...) instance; pointerDir: the directory holding ACTIVE.json and the model dirs
 *  - tag: the warning prefix ('classifier' -> "[classifier] ..."); noun: 'version' | 'bundle'; pointerName: how logs
 *    name the pointer file
 *  - registerFields: model-specific ml_models fields (labels, datasetId, baseModel, ...)
 *  - runFields: model_training_runs fields (datasetId, trainingDataCount, validationDataCount, device, ...)
 *  - trainingData: the ml_models trainingData summary
 *  - train({ modelId, runId, version, outDir, pointer }) -> { card, candidate, active } (candidate/active are
 *    goldenMetrics results with modelId, plus candidate.onShared/onNew when there is an active model; active.labels
 *    is the active card's full label list, card.labels the candidate's trained labels)
 *  - earlyExitOptions: earlyExitAllowlist options (criteria, directions, disabledLabels)
 *  - summarize({ card, candidate, active, earlyExit, allowed }) -> { metrics, run, model }: extra ml_models metrics,
 *    extra COMPLETED-run fields and extra ml_models fields
 *  - reload() -> the modelId the lab serves after its reload (throws when the lab cannot be reached); reloadHint:
 *    the admin call that reloads it by hand; nothingServed: how the reload warning names an empty lab
 * Returns { exitCode, modelId, runId, decision, activated }.
 */
export async function runTrainingPipeline({
  getDb, registry, pointerDir, repoRoot, actor, promote = false, allowDropLabels = false, log = console.log, warn = console.warn, clock = () => new Date(),
  tag, noun = 'version', pointerName = 'ACTIVE.json', nothingServed = `no ${noun}`,
  registerFields = {}, runFields = {}, trainingData, train, earlyExitOptions = {}, summarize = () => ({}), reload, reloadHint
}) {
  const now = () => clock().toISOString();
  const prefix = `[${tag}]`;

  const pointer = readActivePointer(pointerDir);
  const registered = await registry.findActive(getDb);
  if (pointer && registered && registered.modelId !== pointer.modelId) {
    warn(`${prefix} ${pointerName} serves ${pointer.modelId} but ml_models marks ${registered.modelId} PRODUCTION; ${pointerName} is the baseline`);
  }
  if (!pointer && registered) {
    warn(`${prefix} ml_models marks ${registered.modelId} PRODUCTION but there is no ${pointerName} (the lab serves nothing); the gate uses the first-model floor, and an activation retires ${registered.modelId}`);
  }
  const { modelId, runId, version } = registry.newIds(clock());
  const outDir = path.join(pointerDir, modelId);
  await registry.register(getDb, { modelId, version, ...registerFields, parentModelId: pointer?.modelId ?? null, actor, now: now() });
  const run = { runId, modelId, status: 'RUNNING', ...runFields, startedAt: now() };
  await registry.recordRun(getDb, run);

  // Everything from training to the summary is guarded: any failure marks the run FAILED and the model RETIRED.
  let card, candidate, active, decision, earlyExit, allowed, extra;
  try {
    ({ card, candidate, active = null } = await train({ modelId, runId, version, outDir, pointer }));
    if (!Array.isArray(card?.labels)) throw new Error(`model card of ${modelId} has no labels list`);
    if (active) {
      if (!Array.isArray(active.labels)) throw new Error('the train step must return the active model\'s labels (active.labels)');
      // A label the active model serves and the candidate lacks (not requested, or skipped by the trainer).
      candidate.droppedLabels = active.labels.filter(l => !card.labels.includes(l));
    }
    decision = promotionDecision(candidate, active, { allowDropLabels });
    // Ruling FI2: the per-label early-exit allowlist from the same gate-slice scores, written into the candidate's
    // card before any activation, so the lab serves it with the weights. The promotion floor itself is unchanged.
    earlyExit = earlyExitAllowlist(candidate.perLabel, { source: 'gate', now: now(), ...earlyExitOptions });
    writeCardEarlyExit(outDir, earlyExit);
    allowed = allowedFlags(earlyExit);
    const directions = earlyExitOptions.directions ?? ['positive', 'negative'];
    log(`early-exit allowlist ${earlyExit.fingerprint}: ${Object.entries(allowed).map(([l, d]) => `${l} ${directions.map(dir => `${DIRECTION_SIGN[dir]}${d[dir] ? 'Y' : 'n'}`).join('/')}`).join(', ')}`);
    extra = summarize({ card, candidate, active, earlyExit, allowed }) || {};
  } catch (err) {
    try {
      await registry.recordRun(getDb, { ...run, status: 'FAILED', completedAt: now(), error: err.message });
      await registry.transition(getDb, modelId, { status: 'RETIRED', reason: `training or evaluation failed: ${err.message}`, actor, now: now() });
    } catch (bookkeeping) {
      warn(`${prefix} could not record the failure of ${modelId} (run ${runId}) in the registry: ${bookkeeping.message}`);
    }
    throw err; // the training/evaluation error, never the bookkeeping one
  }

  const metrics = {
    golden: { macroF1: candidate.macroF1, earlyExitErrors: candidate.earlyExitErrors, earlyExitErrorRate: candidate.earlyExitErrorRate, pairs: candidate.pairs, sources: candidate.sources, perLabel: candidate.perLabel, earlyExit: { fingerprint: earlyExit.fingerprint, allowed } },
    comparedWith: active ? { modelId: active.modelId, macroF1: active.macroF1, earlyExitErrors: active.earlyExitErrors, pairs: active.pairs, candidateOnShared: { macroF1: candidate.onShared.macroF1, earlyExitErrors: candidate.onShared.earlyExitErrors, pairs: candidate.onShared.pairs },
      candidateOnNew: candidate.onNew ? { labels: Object.keys(candidate.onNew.perLabel), macroF1: candidate.onNew.macroF1, earlyExitErrors: candidate.onNew.earlyExitErrors, earlyExitErrorRate: candidate.onNew.earlyExitErrorRate, pairs: candidate.onNew.pairs } : null,
      droppedLabels: candidate.droppedLabels ?? [] } : null,
    ...extra.metrics
  };
  await registry.recordRun(getDb, { ...run, status: 'COMPLETED', completedAt: now(), metrics, ...extra.run });
  const relDir = path.relative(repoRoot, outDir);
  await registry.transition(getDb, modelId, {
    status: 'SHADOW', reason: 'trained; golden metrics recorded', actor, now: now(),
    patch: {
      ...extra.model,
      metrics: { f1Score: candidate.macroF1, ...metrics },
      trainingData,
      artifacts: { modelPath: relDir, modelCard: `${relDir}/model_card.json` },
      promotion: decision, lastRetrained: now()
    }
  });
  const baseline = active ? `active ${active.modelId}` : `the first-model floor (no active ${noun})`;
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

  // Another run may have activated a model since this one read the pointer; never overwrite it uncompared.
  const current = readActivePointer(pointerDir);
  if ((current?.modelId ?? null) !== (pointer?.modelId ?? null)) {
    log(`not activated: the active ${noun} changed during this run (${pointer?.modelId ?? 'none'} -> ${current?.modelId ?? 'none'}); ${modelId} stays SHADOW. Re-run to compare against ${current?.modelId ?? `no active ${noun}`}.`);
    return { ...result, exitCode: ACTIVE_CHANGED_EXIT_CODE };
  }
  const dropNote = decision.droppedLabels?.length ? `; dropped labels: ${decision.droppedLabels.join(', ')} (--allow-drop-labels)` : '';
  await registry.transition(getDb, modelId, { status: 'CANARY', reason: `golden gate passed vs ${baseline}${dropNote}`, actor, now: now() });
  writeActivePointer({ modelId, dirName: modelId }, pointerDir);
  try {
    await registry.transition(getDb, modelId, { status: 'PRODUCTION', reason: `activated: ${pointerName} points at this ${noun}${dropNote}`, actor, now: now() });
  } catch (err) {
    // Keep the pointer and ml_models consistent: put the pointer back as it was before this activation. A failing
    // restore is warned about but never replaces the original PRODUCTION error.
    try {
      if (pointer) writeActivePointer({ modelId: pointer.modelId, dirName: pointer.dir }, pointerDir);
      else clearActivePointer(pointerDir);
      warn(`${prefix} ${modelId} could not be marked PRODUCTION (${err.message}); restored ${pointerName} to ${pointer?.modelId ?? 'none (removed)'}; ${modelId} stays CANARY`);
    } catch (restoreErr) {
      warn(`${prefix} ${modelId} could not be marked PRODUCTION (${err.message}) and could NOT restore ${pointerName} to ${pointer?.modelId ?? 'none'} (${restoreErr.message}); ${pointerName} still points at ${modelId}, which stays CANARY — fix the pointer by hand before the next run`);
    }
    throw err;
  }
  for (const previous of new Set([pointer?.modelId, registered?.modelId].filter(id => id && id !== modelId))) {
    try {
      await registry.transition(getDb, previous, { status: 'RETIRED', reason: `superseded by ${modelId}`, actor, now: now() });
    } catch (err) {
      warn(`${prefix} could not retire ${previous}: ${err.message}`);
    }
  }
  try {
    const served = await reload();
    if (served === modelId) {
      log(`safety-lab now serves ${served}`);
      return { ...result, activated: true, exitCode: 0 };
    }
    warn(`${prefix} safety-lab reload serves ${served ?? nothingServed}, expected ${modelId}; restart the safety-lab or ${reloadHint}`);
  } catch (err) {
    warn(`${prefix} safety-lab reload failed (${err.message}); it loads ${pointerName} at its next start`);
  }
  return { ...result, activated: true, exitCode: RELOAD_PENDING_EXIT_CODE };
}

/** An integer flag value >= min, or the fallback when absent. */
export function intOption(values, name, fallback, min) {
  const raw = values[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer >= ${min}, got ${raw}`);
  return n;
}

/** Shared CLI entry: strict flags (--help/-h prints usage; an unknown flag throws), options parsed and validated,
 *  all before any DB access; then refuses unless the database factory is on Postgres. Returns the exit code. */
export async function trainingCli({ argv, flags, usage, parseOptions, what, defaultActor, initDb, backendType, getDb, run, log }) {
  const parsed = parseFlags(argv.slice(2), flags);
  if (parsed.help) { log(usage); return 0; }
  const { values } = parsed;
  const options = parseOptions(values);
  await initDb();
  if (backendType() !== 'postgres') throw new Error(`${what} requires DB_BACKEND=postgres (the database factory is not on Postgres)`);
  const result = await run({ getDb, options, actor: values.actor || process.env.USER || defaultActor, python: pythonRunner(values.python || DEFAULT_PYTHON) });
  return result.exitCode;
}
