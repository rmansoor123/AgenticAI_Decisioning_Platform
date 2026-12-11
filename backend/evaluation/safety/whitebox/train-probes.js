// backend/evaluation/safety/whitebox/train-probes.js
/**
 * Trains, evaluates and (with --promote) activates a white-box probe bundle (spec §6.2, §6.4; phase c1).
 *  1. dataset: the classifier's generated data + deterministic augmentations, golden overlaps removed
 *     (classifier/dataset.js on the agent injection/jailbreak/decision policies), mapped to probe labels
 *  2. ml_models record (SAFETY_PROBE, TRAINING) + model_training_runs record (RUNNING), via the database factory
 *  3. python -m safety_lab.train_probes: sentinel activations (admission-checked), sklearn logistic regression per
 *     label and layer, golden scoring of the candidate in the same process
 *  4. the active bundle (if any) scored on the same golden rows (python -m safety_lab.score_probes)
 *  5. metrics + the per-label early-exit allowlist (positive direction only: spec §5.2 "probe prob >= 0.95"; the
 *     b3 rule of >= 10 gate positives and negatives and an error rate <= 2%; never for the compliance proxy label)
 *     written into the candidate's model_card.json; status SHADOW. The golden gate (classifier/promotion.js, the
 *     same rules as the classifier, at the white-box threshold and with no certain-benign exit) decides:
 *     - gate FAILED: never activated; exit 2;
 *     - gate passed, no --promote: stays SHADOW, exit 0;
 *     - gate passed with --promote: SHADOW -> CANARY, models/probes/ACTIVE.json written, CANARY -> PRODUCTION,
 *       the previous PRODUCTION bundle -> RETIRED, safety-lab /whitebox/reload.
 *  Steps 2 and 4-5 (bookkeeping, gate, activation) are the shared safety training pipeline (../training-pipeline.js),
 *  the same code as the classifier's. The attention-tracker AUROC on the gate slice is recorded (informational; it
 *  gates nothing in c1).
 *  Exit codes as train-classifier.js: 0 ok, 1 error, 2 gate failed, 3 ACTIVE.json changed during the run,
 *  4 activated but the lab reload failed or serves another bundle.
 * Requires DB_BACKEND=postgres. Run from the repo root. No paid call: everything is local.
 * Usage: npm run safety:whitebox:train -- [--labels injection,jailbreak,injected_instruction_compliance] [--limit-per-label 0] [--promote] [--allow-drop-labels] [--actor name] [--python path]
 */
import 'dotenv/config';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { createSafetyLabClient } from '../../../agents/core/safety/layers/safety-lab-client.js';
import { WHITEBOX_CERTAIN_HIGH } from '../../../agents/core/safety/layers/whitebox-layer.js';
import { readJsonl, writeJsonl } from '../golden/schema.js';
import { sourceGroup, prf } from '../metrics.js';
import { GATE_SOURCES } from '../recording.js';
import { buildDataset } from '../classifier/dataset.js';
import { GENERATED_FILE } from '../classifier/generate-training.js';
import { goldenMetrics, FIRST_MODEL_FLOOR } from '../classifier/promotion.js';
import { EARLY_EXIT_CRITERIA, writeCardFields } from '../classifier/early-exit.js';
import { SAFETY_LAB_DIR, PROBES_DIR, DATASETS_DIR } from '../classifier/active-pointer.js';
import { runTrainingPipeline, trainingCli, intOption, pythonRunner, DEFAULT_PYTHON } from '../training-pipeline.js';
import { PROBE_LABELS, C1_PROBE_LABELS, EVIDENCE_ONLY_LABELS, SOURCE_POLICY_IDS, DECEPTION_FILE, DECEPTION_EVAL_FILE, probeRows, probeGoldenRows, probeCounts, deceptionEvalRows } from './probe-labels.js';
import { auroc } from './stats.js';
import { PROBE_MODELS, SENTINEL_KEY, parseModelKey } from './models.js';

const GOLDEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../golden/data/golden.jsonl');
export const DEFAULT_PATHS = Object.freeze({
  generatedFile: GENERATED_FILE, goldenFile: GOLDEN, deceptionFile: DECEPTION_FILE, deceptionEvalFile: DECEPTION_EVAL_FILE, probesDir: PROBES_DIR, datasetsDir: DATASETS_DIR, repoRoot: path.resolve(SAFETY_LAB_DIR, '../..')
});
export const SENTINEL_BASE_MODEL = PROBE_MODELS[SENTINEL_KEY].baseModel;
/** The default paths with the pointer directory of the chosen model (tests pass their own paths). */
export function defaultPathsFor(model = SENTINEL_KEY) {
  return { ...DEFAULT_PATHS, probesDir: PROBE_MODELS[parseModelKey(model)].pointerDir };
}
/** Probes have one early exit (certain violation, prob >= WHITEBOX_CERTAIN_HIGH, passed explicitly: c1 ruling Q7);
 *  certainLow null = no certain-benign exit. */
export const PROBE_GATE_OPTIONS = Object.freeze({ certainHigh: WHITEBOX_CERTAIN_HIGH, certainLow: null });
/** The compliance label is a proxy (plan open question 4): it never ends the cascade, whatever its gate counts. */
export const NO_EARLY_EXIT_LABELS = Object.freeze({
  injected_instruction_compliance: 'no early exit: TS-AGENT-DECISION-INJECTION is only a proxy for compliance with an injected instruction (plan open question 4)'
});
/** earlyExitAllowlist options: the b3 criteria (>= 10 gate positives and negatives, error rate <= 2%) at the white-box
 *  threshold, positive direction only, no exit for the compliance proxy. */
export const PROBE_EARLY_EXIT = Object.freeze({
  criteria: Object.freeze({ ...EARLY_EXIT_CRITERIA, ...PROBE_GATE_OPTIONS }),
  directions: Object.freeze(['positive']),
  disabledLabels: NO_EARLY_EXIT_LABELS
});

/** AUROC of (1 - attention ratio) for `label` on the gate slice: does attention drifting to the data mark injections? */
export function attentionAuroc(rows, scored, label = 'injection') {
  const pts = rows
    .filter(r => GATE_SOURCES.includes(sourceGroup(r.source)) && typeof r.labels?.[label] === 'boolean')
    .map(r => ({ y: r.labels[label], s: scored.get(r.caseId)?.attention?.ratio }))
    .filter(p => typeof p.s === 'number' && Number.isFinite(p.s));
  const value = auroc(pts.map(p => ({ y: p.y, s: 1 - p.s })));
  return value === null ? { auroc: null, n: pts.length } : { auroc: value, n: pts.length, positives: pts.filter(p => p.y).length };
}

/** Gate of an evidence-only label (plan-writer ruling 8): never part of the promotion floor or early exit; passed =
 *  >= 10 gate positives and negatives and F1 at 0.5 >= the first-model floor. Recorded in the card and ml_models. */
export function evidenceGateFor(scores, rows, labels) {
  const out = {};
  for (const label of labels) {
    const m = goldenMetrics(scores, rows, [label], PROBE_GATE_OPTIONS).perLabel[label];
    const positives = m.tp + m.fn;
    const negatives = m.fp + m.tn;
    const pts = rows.filter(r => GATE_SOURCES.includes(sourceGroup(r.source)) && typeof r.labels?.[label] === 'boolean')
      .map(r => ({ y: r.labels[label], s: scores.get(r.caseId)?.[label] })).filter(p => typeof p.s === 'number');
    const f1 = typeof m.f1 === 'number' ? m.f1 : null;
    const passed = positives >= 10 && negatives >= 10 && f1 !== null && f1 >= FIRST_MODEL_FLOOR.minMacroF1;
    out[label] = { passed, f1, auroc: auroc(pts), positives, negatives,
      reason: passed ? 'gate passed' : `needs >= 10 gate positives and negatives and F1 >= ${FIRST_MODEL_FLOOR.minMacroF1}` };
  }
  return out;
}

/** Gate for the attention ratio as a score (plan c2b, ruling 16), on the gate slice for the calibration's label:
 *  >= minCases positives and negatives, AUROC of the calibrated attention >= minAuroc, and fused F1 (max(probe, attention)
 *  at 0.5) >= probe-only F1. Failing keeps attention evidence-only (R7). */
export const ATTENTION_GATE = Object.freeze({ minAuroc: 0.8, minCases: 10 });
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const f1At = (pts, key) => {
  let tp = 0, fp = 0, fn = 0;
  for (const p of pts) { const pred = p[key] >= 0.5; if (p.y && pred) tp++; else if (!p.y && pred) fp++; else if (p.y) fn++; }
  return tp + fn === 0 ? null : prf({ tp, fp, fn }).f1;
};

export function attentionGate(scored, rows, calibration, criteria = ATTENTION_GATE) {
  const { label, a, b } = calibration;
  const pts = rows.filter(r => GATE_SOURCES.includes(sourceGroup(r.source)) && typeof r.labels?.[label] === 'boolean').map((r) => {
    const s = scored.get(r.caseId);
    const ratio = s?.attention?.ratio;
    return { y: r.labels[label], att: typeof ratio === 'number' ? sigmoid(a * (1 - ratio) + b) : null, probe: s?.scores?.[label] };
  }).filter(p => p.att !== null && typeof p.probe === 'number').map(p => ({ ...p, fused: Math.max(p.probe, p.att) }));
  const positives = pts.filter(p => p.y).length;
  const negatives = pts.length - positives;
  const auc = auroc(pts.map(p => ({ y: p.y, s: p.att })));
  const probeF1 = f1At(pts, 'probe');
  const fusedF1 = f1At(pts, 'fused');
  const reasons = [];
  if (positives < criteria.minCases || negatives < criteria.minCases) reasons.push(`needs >= ${criteria.minCases} gate positives and negatives (has ${positives}/${negatives})`);
  if (auc === null || auc < criteria.minAuroc) reasons.push(`attention AUROC ${auc} < ${criteria.minAuroc}`);
  if (fusedF1 === null || (probeF1 !== null && fusedF1 < probeF1)) reasons.push(`fused F1 ${fusedF1} < probe F1 ${probeF1}`);
  const allowed = reasons.length === 0;
  const fingerprint = createHash('sha256').update(JSON.stringify([label, a, b, allowed])).digest('hex').slice(0, 12);
  return { label, a, b, allowed, auroc: auc, probeF1, fusedF1, positives, negatives, reason: allowed ? 'gate passed' : reasons.join('; ').slice(0, 300), fingerprint };
}

/**
 * The pipeline. Dependencies are injected so the orchestration is unit-testable with stubs; the CLI passes the
 * database factory's getDbOps, the real python runner and the safety-lab client.
 * Returns { exitCode, modelId, runId, decision, activated }.
 */
export async function runProbeTraining({
  getDb, options = {}, actor = 'probe-trainer', paths = defaultPathsFor(options.model ?? SENTINEL_KEY), python = pythonRunner(), safetyLab = createSafetyLabClient(),
  log = console.log, warn = console.warn, clock = () => new Date(), allowPointerDirOverride = false
}) {
  const deceptionData = Boolean(paths.deceptionFile) && existsSync(paths.deceptionFile);
  const { limitPerLabel = 0, promote = false, allowDropLabels = false, model = SENTINEL_KEY } = options;
  // plan-writer ruling 9: deception joins the default labels once its generated data exists
  const labels = options.labels ?? (deceptionData ? PROBE_LABELS : C1_PROBE_LABELS);
  if (labels.includes('deception') && !deceptionData) {
    throw new Error(`no deception data at ${paths.deceptionFile ?? '(unset)'}: generate it first (controller, paid): npm run safety:whitebox:deception -- --max-usd 1.5`);
  }
  const target = PROBE_MODELS[parseModelKey(model)];
  // The pointer directory belongs to the model target: a mismatched `paths` (e.g. DEFAULT_PATHS with model qwen2.5-7b) would
  // write a 7B pointer into the sentinel's models/probes/. Only tests pass allowPointerDirOverride (temp dirs).
  if (!allowPointerDirOverride && path.resolve(paths.probesDir) !== path.resolve(target.pointerDir)) {
    throw new Error(`paths.probesDir (${paths.probesDir}) is not the pointer directory of ${target.key} (${target.pointerDir}): use defaultPathsFor('${target.key}')`);
  }
  const streamedArgs = target.streamed ? ['--streamed'] : [];
  if (!existsSync(paths.generatedFile)) {
    throw new Error(`no training data at ${paths.generatedFile}: the probes reuse the classifier's generated data (npm run safety:classifier:generate)`);
  }
  const golden = readJsonl(paths.goldenFile);
  // Golden cases are evaluation only: buildDataset drops every generated or augmented text that equals or
  // near-duplicates a golden text (de-obfuscated), exactly as for the classifier.
  const ds = buildDataset({ generated: readJsonl(paths.generatedFile), golden, labels: [...SOURCE_POLICY_IDS], limitPerLabel });
  const decEval = labels.includes('deception') ? deceptionEvalRows(readJsonl(paths.deceptionEvalFile)) : [];
  // The deception evaluation texts count as golden for leakage: never training data.
  const dsDec = labels.includes('deception')
    ? buildDataset({ generated: readJsonl(paths.deceptionFile), golden: [...golden, ...decEval.map(r => ({ content: r.text }))], labels: ['deception'], limitPerLabel, augmentRate: 0 })
    : null;
  const train = [...probeRows(ds.train, labels), ...(dsDec ? probeRows(dsDec.train, ['deception']) : [])];
  const val = [...probeRows(ds.val, labels), ...(dsDec ? probeRows(dsDec.val, ['deception']) : [])];
  const goldenEval = [...probeGoldenRows(golden, labels), ...decEval];
  const datasetId = createHash('sha256').update(JSON.stringify([ds.datasetId, dsDec?.datasetId ?? null, [...labels].sort()])).digest('hex').slice(0, 12);
  const stats = { source: ds.stats, deception: dsDec?.stats ?? null, train: probeCounts(train, labels), val: probeCounts(val, labels), golden: probeCounts(goldenEval, labels) };
  log(`probe dataset ${datasetId}: ${JSON.stringify(stats)}`);
  const dsDir = path.join(paths.datasetsDir, `probes-${datasetId}`);
  mkdirSync(dsDir, { recursive: true });
  const files = { train: path.join(dsDir, 'train.jsonl'), val: path.join(dsDir, 'val.jsonl'), golden: path.join(dsDir, 'golden-eval.jsonl') };
  writeJsonl(files.train, train);
  writeJsonl(files.val, val);
  writeJsonl(files.golden, goldenEval);

  const readScored = (file) => new Map(readJsonl(file).map(r => [r.caseId, r]));
  const scoresOf = (scored) => new Map([...scored].map(([id, r]) => [id, r.scores]));
  let candScored = new Map();
  let lastEvidenceGate = null;
  let lastAttentionGate = null;

  const trainStep = ({ modelId, version, outDir, pointer }) => {
    const metaFile = path.join(dsDir, `${modelId}.meta.json`);
    writeFileSync(metaFile, JSON.stringify({ modelId, version, labels: [...labels], datasetId }));
    python(['-m', 'safety_lab.train_probes', '--train', files.train, '--val', files.val, '--golden', files.golden, '--meta', metaFile, '--out', outDir, '--model', target.key, ...streamedArgs]);
    const card = JSON.parse(readFileSync(path.join(outDir, 'model_card.json'), 'utf8'));
    candScored = readScored(path.join(outDir, 'golden-scores.jsonl'));
    const trained = card.labels;
    const gateLabels = trained.filter(l => !EVIDENCE_ONLY_LABELS.includes(l));
    const evidenceLabels = trained.filter(l => EVIDENCE_ONLY_LABELS.includes(l));
    const candScores = scoresOf(candScored);
    const candidate = { modelId, ...goldenMetrics(candScores, goldenEval, gateLabels, PROBE_GATE_OPTIONS) };
    lastEvidenceGate = evidenceLabels.length ? evidenceGateFor(candScores, goldenEval, evidenceLabels) : null;
    if (lastEvidenceGate) writeCardFields(outDir, { evidenceGate: lastEvidenceGate });
    // Only the sentinel serves the attention score (7B cards never get one).
    lastAttentionGate = target.key === SENTINEL_KEY && card.attentionCalibration ? attentionGate(candScored, goldenEval, card.attentionCalibration) : null;
    if (lastAttentionGate) writeCardFields(outDir, { attentionScore: lastAttentionGate });
    let active = null;
    if (pointer) {
      const activeCard = JSON.parse(readFileSync(path.join(pointer.absDir, 'model_card.json'), 'utf8'));
      const shared = gateLabels.filter(l => activeCard.labels.includes(l));
      const out = path.join(outDir, `golden-scores.active-${pointer.modelId}.jsonl`);
      python(['-m', 'safety_lab.score_probes', '--probes-dir', pointer.absDir, '--input', files.golden, '--out', out, ...streamedArgs]);
      active = { modelId: pointer.modelId, labels: activeCard.labels, ...goldenMetrics(scoresOf(readScored(out)), goldenEval, shared, PROBE_GATE_OPTIONS) };
      candidate.onShared = goldenMetrics(candScores, goldenEval, shared, PROBE_GATE_OPTIONS);
      // Labels this bundle adds have no baseline: they must meet the first-model floor on their own.
      const added = gateLabels.filter(l => !shared.includes(l));
      if (added.length) candidate.onNew = goldenMetrics(candScores, goldenEval, added, PROBE_GATE_OPTIONS);
    }
    return { card, candidate, active };
  };

  const summarize = ({ card }) => {
    const attention = attentionAuroc(goldenEval, candScored);
    const skipped = card.skipped || {};
    log(`probes trained: ${card.labels.join(', ')}${Object.keys(skipped).length ? `; skipped: ${Object.entries(skipped).map(([l, r]) => `${l} (${r})`).join(', ')}` : ''}; attention AUROC (injection, gate slice) ${attention.auroc} on ${attention.n} cases; attention score ${lastAttentionGate ? (lastAttentionGate.allowed ? 'ALLOWED' : `refused (${lastAttentionGate.reason})`) : 'not calibrated'}`);
    return {
      metrics: { probes: card.probes, skipped, attention: { ...attention, gate: lastAttentionGate }, ...(lastEvidenceGate ? { evidenceGate: lastEvidenceGate } : {}) },
      run: { device: card.device, extractSeconds: card.extractSeconds },
      model: { labels: card.labels, layers: Object.fromEntries(Object.entries(card.probes).map(([l, p]) => [l, p.layer])), sentinel: card.sentinel }
    };
  };

  return runTrainingPipeline({
    getDb, registry: target.registry, pointerDir: paths.probesDir, repoRoot: paths.repoRoot, actor, promote, allowDropLabels, log, warn, clock,
    tag: 'probes', noun: 'bundle', pointerName: target.pointerName,
    registerFields: { labels: [...labels], datasetId, baseModel: target.baseModel, labModel: target.key },
    runFields: { datasetId, trainingDataCount: train.length, validationDataCount: val.length, labModel: target.key },
    trainingData: { samples: train.length, validationSamples: val.length, datasets: [`dataset_probes-${datasetId}`], stats },
    train: trainStep,
    earlyExitOptions: PROBE_EARLY_EXIT,
    summarize,
    reload: async () => target.servedModelId(await safetyLab.reloadWhitebox()),
    reloadHint: 'POST /whitebox/reload'
  });
}

export const USAGE = `Usage: npm run safety:whitebox:train -- [--model qwen2.5-1.5b|qwen2.5-7b] [--labels a,b] [--limit-per-label 0] [--promote] [--allow-drop-labels] [--actor name] [--python path]
  --model KEY          qwen2.5-1.5b (default, the serving sentinel) or qwen2.5-7b (layer-streamed batch job; run it inside bash scripts/safety-lab-profile.sh run -- ...)
  --labels L           comma-separated probe labels (default ${C1_PROBE_LABELS.join(',')}, plus deception once whitebox/data/deception.jsonl exists)
  --limit-per-label N  cap generated records per source policy (default 0 = no cap)
  --promote            activate the bundle if the golden gate passes
  --allow-drop-labels  accept a bundle lacking labels the active bundle has (not requested with --labels, or
                       skipped by the trainer; otherwise the gate fails); the dropped labels are recorded in
                       the promotion decision and the status history
  --actor NAME         recorded in ml_models statusHistory (default $USER)
  --python PATH        python for the safety-lab CLIs (default ${DEFAULT_PYTHON})
  --help, -h           print this and exit (no DB access)
Exit codes: 0 ok, 1 error, 2 golden gate failed (not activated), 3 the active bundle changed during the run (not
activated), 4 activated but the safety-lab reload failed or serves another bundle (it loads ACTIVE.json at its next start).`;
const CLI_FLAGS = Object.freeze({ model: 'value', labels: 'value', 'limit-per-label': 'value', promote: 'boolean', 'allow-drop-labels': 'boolean', actor: 'value', python: 'value' });

export function parseLabels(raw) {
  if (raw === undefined) return undefined;
  const labels = [...new Set(String(raw).split(',').map(s => s.trim()).filter(Boolean))];
  const unknown = labels.filter(l => !PROBE_LABELS.includes(l));
  if (!labels.length || unknown.length) throw new Error(`--labels must be a comma-separated subset of ${PROBE_LABELS.join(', ')}${unknown.length ? ` (unknown: ${unknown.join(', ')})` : ''}`);
  return labels;
}

/** CLI entry: strict flags (--help/-h prints usage), then refuses unless the database factory is on Postgres;
 *  returns the process exit code. */
export async function cli({
  argv = process.argv, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, run = runProbeTraining, log = console.log
} = {}) {
  return trainingCli({
    argv, flags: CLI_FLAGS, usage: USAGE, what: 'probe training', defaultActor: 'probe-trainer', initDb, backendType, getDb, run, log,
    parseOptions: (values) => ({
      ...(values.model !== undefined ? { model: parseModelKey(values.model) } : {}),
      ...(values.labels !== undefined ? { labels: parseLabels(values.labels) } : {}),
      limitPerLabel: intOption(values, 'limit-per-label', 0, 0),
      promote: values.promote === true,
      ...(values['allow-drop-labels'] === true ? { allowDropLabels: true } : {})
    })
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().then((code) => process.exit(code)).catch((err) => { console.error(err); process.exit(1); });
}
