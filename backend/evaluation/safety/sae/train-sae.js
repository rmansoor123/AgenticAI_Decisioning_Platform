// backend/evaluation/safety/sae/train-sae.js
/**
 * Trains, gates and (with --promote) activates a self-trained SAE on the sentinel's residual stream (spec §6.2; amendment
 * 2026-12-08; plan c2b Task 3, plan-writer ruling 17).
 *  1. texts: the classifier's and deception's generated texts (classifierInputText), golden and deception-evaluation
 *     overlaps removed (createGoldenLeakIndex), de-duplicated; plus the pinned wikitext-103 validation + test (Python side)
 *  2. ml_models (SAFETY_SAE, TRAINING) + model_training_runs (RUNNING) through the database factory
 *  3. python -m safety_lab.train_sae at the active sentinel bundle's injection probe layer (default 14)
 *  4. quality floor: FVU <= 0.35 and dead fraction <= 0.25, else SHADOW and exit 2 (never activated)
 *  5. --promote: bundle-activation.js (models/sae/ACTIVE.json, PRODUCTION, previous RETIRED, POST /sae/reload)
 * Local (no paid call). Label the features afterwards (paid): npm run safety:sae:label -- --max-usd 1
 * Requires DB_BACKEND=postgres. Run from the repo root.
 * Usage: npm run safety:sae:train -- [--layer 14] [--max-tokens 600000] [--epochs 2] [--batch 4096] [--lr 2e-4] [--no-wikitext] [--promote] [--actor name] [--python path]
 */
import 'dotenv/config';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { createSafetyLabClient } from '../../../agents/core/safety/layers/safety-lab-client.js';
import { classifierInputText } from '../../../agents/core/safety/layers/classifier-layer.js';
import { readJsonl, writeJsonl } from '../golden/schema.js';
import { createGoldenLeakIndex, normalizeForDedupe } from '../classifier/dataset.js';
import { GENERATED_FILE } from '../classifier/generate-training.js';
import { SAE_DIR, PROBES_DIR, DATASETS_DIR, SAFETY_LAB_DIR, readActivePointer } from '../classifier/active-pointer.js';
import { trainingCli, intOption, pythonRunner, DEFAULT_PYTHON, GATE_FAILED_EXIT_CODE } from '../training-pipeline.js';
import { activateBundle } from '../bundle-activation.js';
import { DECEPTION_FILE, DECEPTION_EVAL_FILE } from '../whitebox/probe-labels.js';
import { saeRegistry } from './registry.js';

const GOLDEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../golden/data/golden.jsonl');
export const DEFAULT_PATHS = Object.freeze({ generatedFile: GENERATED_FILE, goldenFile: GOLDEN, deceptionFile: DECEPTION_FILE, deceptionEvalFile: DECEPTION_EVAL_FILE,
  saeDir: SAE_DIR, probesDir: PROBES_DIR, datasetsDir: DATASETS_DIR, repoRoot: path.resolve(SAFETY_LAB_DIR, '../..') });
export const SAE_QUALITY = Object.freeze({ maxFvu: 0.35, maxDeadFraction: 0.25 });
export const DEFAULT_LAYER = 14;
const BASE_MODEL = 'Qwen/Qwen2.5-1.5B-Instruct';

/** Domain texts for the SAE: generated (classifier + deception) texts minus golden / evaluation overlaps and duplicates. */
export function saeTexts({ generated, deception = [], golden, deceptionEval = [] }) {
  const leak = createGoldenLeakIndex([...golden.map(c => classifierInputText(c.content)), ...deceptionEval.map(c => c.text)]);
  const seen = new Set();
  const out = [];
  for (const rec of [...generated, ...deception]) {
    const text = classifierInputText(rec.content);
    const key = normalizeForDedupe(text);
    if (!key || seen.has(key) || leak.check(text)) continue;
    seen.add(key);
    out.push({ id: rec.id, text, source: 'domain' });
  }
  return out;
}

/** The layer of the active sentinel bundle's injection probe (where the SAE is most useful as evidence), else 14. */
export function defaultSaeLayer(probesDir) {
  try {
    const pointer = readActivePointer(probesDir);
    if (!pointer) return DEFAULT_LAYER;
    const card = JSON.parse(readFileSync(path.join(pointer.absDir, 'model_card.json'), 'utf8'));
    const layer = card?.probes?.injection?.layer;
    return Number.isInteger(layer) ? layer : DEFAULT_LAYER;
  } catch {
    return DEFAULT_LAYER;
  }
}

export function qualityGate(card, criteria = SAE_QUALITY) {
  const fvu = card?.metrics?.fvu;
  const dead = card?.metrics?.deadFraction;
  const reasons = [];
  if (!(typeof fvu === 'number' && fvu <= criteria.maxFvu)) reasons.push(`FVU ${fvu} > ${criteria.maxFvu}`);
  if (!(typeof dead === 'number' && dead <= criteria.maxDeadFraction)) reasons.push(`dead fraction ${dead} > ${criteria.maxDeadFraction}`);
  return { passed: reasons.length === 0, reasons, fvu, deadFraction: dead };
}

export async function runSaeTraining({
  getDb, options = {}, actor = 'sae-trainer', paths = DEFAULT_PATHS, python = pythonRunner(), safetyLab = createSafetyLabClient(),
  log = console.log, warn = console.warn, clock = () => new Date()
}) {
  const { maxTokens = 600000, epochs = 2, wikitext = true, promote = false, batch = 4096, lr } = options;
  const layer = options.layer ?? defaultSaeLayer(paths.probesDir);
  const now = () => clock().toISOString();
  if (!existsSync(paths.generatedFile)) throw new Error(`no generated texts at ${paths.generatedFile}`);
  const texts = saeTexts({
    generated: readJsonl(paths.generatedFile), golden: readJsonl(paths.goldenFile),
    deception: existsSync(paths.deceptionFile) ? readJsonl(paths.deceptionFile) : [],
    deceptionEval: existsSync(paths.deceptionEvalFile) ? readJsonl(paths.deceptionEvalFile) : []
  });
  const datasetId = createHash('sha256').update(JSON.stringify([texts.map(t => t.id), layer, maxTokens, wikitext])).digest('hex').slice(0, 12);
  const dsDir = path.join(paths.datasetsDir, `sae-${datasetId}`);
  mkdirSync(dsDir, { recursive: true });
  const textsFile = path.join(dsDir, 'texts.jsonl');
  writeJsonl(textsFile, texts);
  log(`SAE dataset ${datasetId}: ${texts.length} domain texts${wikitext ? ' + wikitext-103 validation/test' : ''}; layer ${layer}`);

  await saeRegistry.retireStaleTraining(getDb, { actor, now: now() });
  const pointer = readActivePointer(paths.saeDir);
  const registered = await saeRegistry.findActive(getDb);
  const { modelId, runId, version } = saeRegistry.newIds(clock());
  const outDir = path.join(paths.saeDir, modelId);
  await saeRegistry.register(getDb, { modelId, version, labels: [], layer, datasetId, baseModel: BASE_MODEL, labModel: 'qwen2.5-1.5b',
    parentModelId: pointer?.modelId ?? null, actor, now: now() });
  const run = { runId, modelId, status: 'RUNNING', datasetId, trainingDataCount: texts.length, labModel: 'qwen2.5-1.5b', startedAt: now() };
  await saeRegistry.recordRun(getDb, run);
  let card;
  try {
    const metaFile = path.join(dsDir, `${modelId}.meta.json`);
    writeFileSync(metaFile, JSON.stringify({ modelId, version, datasetId }));
    python(['-m', 'safety_lab.train_sae', '--texts', textsFile, '--meta', metaFile, '--out', outDir, '--layer', String(layer),
      '--max-tokens', String(maxTokens), '--epochs', String(epochs), '--batch', String(batch), ...(lr !== undefined ? ['--lr', String(lr)] : []), ...(wikitext ? ['--wikitext'] : [])]);
    card = JSON.parse(readFileSync(path.join(outDir, 'model_card.json'), 'utf8'));
  } catch (err) {
    try {
      await saeRegistry.recordRun(getDb, { ...run, status: 'FAILED', completedAt: now(), error: err.message });
      await saeRegistry.transition(getDb, modelId, { status: 'RETIRED', reason: `training failed: ${err.message}`, actor, now: now() });
    } catch (bookkeeping) {
      warn(`[sae] could not record the failure of ${modelId}: ${bookkeeping.message}`);
    }
    throw err;
  }
  const gate = qualityGate(card);
  const metrics = { ...card.metrics, liveFeatures: card.liveFeatures ?? null, quality: gate };
  await saeRegistry.recordRun(getDb, { ...run, status: 'COMPLETED', completedAt: now(), metrics, device: card.device });
  const relDir = path.relative(paths.repoRoot, outDir);
  await saeRegistry.transition(getDb, modelId, { status: 'SHADOW', reason: 'trained; quality metrics recorded', actor, now: now(),
    patch: { metrics, layer: card.layer, dSae: card.dSae, k: card.k, artifacts: { modelPath: relDir, modelCard: `${relDir}/model_card.json` }, lastRetrained: now() } });
  log(`SAE ${modelId}: FVU ${gate.fvu}, dead fraction ${gate.deadFraction}, live features ${card.liveFeatures}`);
  const result = { modelId, runId, gate, activated: false };
  if (!gate.passed) {
    log(`SAE quality floor FAILED (${gate.reasons.join('; ')}); ${modelId} stays SHADOW and was not activated`);
    return { ...result, exitCode: GATE_FAILED_EXIT_CODE };
  }
  if (!promote) {
    log(`SAE quality floor passed; ${modelId} stays SHADOW (pass --promote to activate it)`);
    return { ...result, exitCode: 0 };
  }
  const act = await activateBundle({
    getDb, registry: saeRegistry, pointerDir: paths.saeDir, pointerName: 'models/sae/ACTIVE.json', modelId, startPointer: pointer, registered, actor, now,
    reason: `quality floor passed (FVU ${gate.fvu}, dead ${gate.deadFraction})`, reload: async () => (await safetyLab.reloadSae())?.sae?.modelId ?? null,
    reloadHint: 'POST /sae/reload', log, warn, tag: 'sae'
  });
  if (act.activated) log(`label the features next (paid, controller): npm run safety:sae:label -- --max-usd 1`);
  return { ...result, ...act };
}

export const USAGE = `Usage: npm run safety:sae:train -- [--layer 14] [--max-tokens 600000] [--epochs 2] [--batch 4096] [--lr 2e-4] [--no-wikitext] [--promote] [--actor name] [--python path]
  --layer N        residual layer (default: the active sentinel bundle's injection probe layer, else 14)
  --max-tokens N   captured tokens (default 600000; ~1.8 GB float16 memmap, deleted afterwards)
  --epochs N       training epochs (default 2)
  --batch N        training batch size (default 4096, min 256); a smaller batch gives more Adam steps
  --lr X           learning rate override (positive, <= 1e-2; default: the trainer's)
  --no-wikitext    domain texts only (default: also the pinned wikitext-103 validation + test)
  --promote        activate the SAE when it passes the quality floor (FVU <= 0.35, dead fraction <= 0.25)
  --actor NAME     recorded in ml_models statusHistory (default $USER)
  --python PATH    python for the safety-lab CLI (default ${DEFAULT_PYTHON})
  --help, -h       print this and exit (no DB access)
Local (no paid call). Free memory first: ollama stop llama-guard3:8b. Exit codes: 0 ok, 1 error, 2 quality floor failed, 3 the active SAE changed, 4 reload pending.`;
const CLI_FLAGS = Object.freeze({ layer: 'value', 'max-tokens': 'value', epochs: 'value', batch: 'value', lr: 'value', 'no-wikitext': 'boolean', promote: 'boolean', actor: 'value', python: 'value' });

function lrOption(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1e-2) throw new Error(`--lr must be a positive number <= 0.01, got ${raw}`);
  return n;
}

export async function cli({ argv = process.argv, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, run = runSaeTraining, log = console.log } = {}) {
  return trainingCli({
    argv, flags: CLI_FLAGS, usage: USAGE, what: 'SAE training', defaultActor: 'sae-trainer', initDb, backendType, getDb, run, log,
    parseOptions: (values) => ({
      ...(values.layer !== undefined ? { layer: intOption(values, 'layer', DEFAULT_LAYER, 0) } : {}),
      maxTokens: intOption(values, 'max-tokens', 600000, 1000), epochs: intOption(values, 'epochs', 2, 1), batch: intOption(values, 'batch', 4096, 256),
      ...(values.lr !== undefined ? { lr: lrOption(values.lr) } : {}),
      wikitext: values['no-wikitext'] !== true, promote: values.promote === true
    })
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().then((code) => process.exit(code)).catch((err) => { console.error(err); process.exit(1); });
}
