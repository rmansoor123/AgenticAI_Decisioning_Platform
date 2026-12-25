// backend/evaluation/payments/training-export.js
/**
 * Offline training export for pay-risk-v1 (plan P4 rulings 4-6). Each seed is replayed through the REAL ingestion on a private
 * in-memory db (replay.js); every scored checkout's enriched event and gathered inputs are captured at score time
 * (scoreCheckout onInputs), exported through the parity views and re-computed (export_not_faithful otherwise). Labels: yTruth
 * from the plan's ground truth (checkout-detectable patterns only), yDispute from the REAL dispute pipeline (submit_manual,
 * simulated issuer): a non-padded chargeback of category 'fraud' that ended lost. y = yTruth OR yDispute. This tree may read
 * labels (label wall). Nothing touches Postgres, Kafka, Redis, Neo4j, Triton or an LLM. Files go to
 * backend/ml-training/payments/data/ (gitignored).
 * Split integrity: every seed is its own world (run id, merchants and buyers derive from the seed), the exported splits are
 * seed-disjoint (split_integrity) and anchored in time order; held-out, benchmark and spent seeds are never exported
 * (seed_not_allowed). pattern / labelId / persona / runId / accountId are row metadata for grouping and reporting only:
 * the model input is `vector` (toModelVector of the recomputed signal) and nothing else.
 */
import { mkdirSync, writeFileSync, createWriteStream } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { isDeepStrictEqual } from 'util';
import { computeFeatures, FEATURES_VERSION } from '../../agents/core/payment-risk/features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING, toModelVector } from '../../agents/core/payment-risk/model-vector.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { CHECKOUT_TOPIC } from '../../services/payments/constants.js';
import { planFor } from './datasets.js';
import { replayPaymentsPlan } from './replay.js';
import { exportEvent, exportInputs } from './parity-fixture.js';
import { runDisputeEpisode, assertEpisodeComplete } from './dispute-eval.js';
import { OBJECTIVE_PATTERNS } from './calibrate.js';
import { EVAL_SECRET, PAY_TRAINING_SPLITS, PAY_CALIBRATION_SEEDS, PAY_DATASET_ANCHOR, PAY_DATASET_DEFAULTS, PAY_SPENT_HELD_OUT_RANGES, PAY_INTELLIGENCE_HELD_OUT_SEEDS, PAY_BENCHMARK_SEEDS } from './seeds.js';

export const TRAINING_EXPORT_VERSION = 'pay-training-export-v1';
export const TRAINING_SPLIT_NAMES = Object.freeze(['train', 'validation', 'test', 'calibration']);
export const DEFAULT_OUT_DIR = fileURLToPath(new URL('../../ml-training/payments/data/', import.meta.url));
/** The fields of every exported row (Task 4 reads these; nothing else is written). */
export const ROW_FIELDS = Object.freeze(['split', 'seed', 'runId', 'checkoutId', 'ts', 'accountId', 'labelId', 'pattern', 'persona', 'coverage', 'yTruth', 'yDispute', 'disputeState', 'y', 'event', 'inputs', 'vector']);
/** The analyst policy whose real dispute outcomes label the rows (ruling 5). */
export const LABEL_DISPUTE_POLICY = 'submit_manual';
const SPLITS = Object.freeze({ ...PAY_TRAINING_SPLITS, calibration: Object.freeze({ seeds: PAY_CALIBRATION_SEEDS, anchor: PAY_DATASET_ANCHOR }) });
const NEVER = new Set([...PAY_SPENT_HELD_OUT_RANGES, ...PAY_INTELLIGENCE_HELD_OUT_SEEDS, ...PAY_BENCHMARK_SEEDS]);
const err = (code, m) => Object.assign(new Error(m), { code });
const assertAllowed = (seed) => { if (NEVER.has(seed)) throw err('seed_not_allowed', `seed ${seed} is held out or spent: never exported for training`); };
const emptyStats = () => ({ rows: 0, positives: 0, positivesBySource: { truth_only: 0, dispute_only: 0, both: 0 }, benignWithDisputeLabel: 0 });

export async function exportSeed(seed, { split, anchor, dataset = {} }) {
  assertAllowed(seed);
  const opts = { ...dataset, anchor };
  const { plan, fixture } = planFor(seed, opts);
  const features = new Map();
  const captured = new Map();
  await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, capture: (id, f) => features.set(id, f), captureInputs: (id, inputs, event) => captured.set(id, { event: exportEvent(event), inputs: exportInputs(inputs) }) });
  // Strict (dispute_eval_incomplete): a refused, received, flagged or missing chargeback would silently drop a dispute label.
  const episode = assertEpisodeComplete(await runDisputeEpisode({ seed, policy: LABEL_DISPUTE_POLICY, dataset: opts }));
  const outcomeOf = new Map(episode.outcomes.map(o => [o.checkoutId, o]));
  const labelOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l])));
  const personaOf = new Map(plan.actors.map(a => [a.buyerId, a.persona]));
  const rows = [];
  const stats = emptyStats();
  for (const ev of plan.events) {
    if (ev.topic !== CHECKOUT_TOPIC || !features.has(ev.value.checkoutId)) continue;
    const id = ev.value.checkoutId;
    const { event, inputs } = captured.get(id);
    const { signal } = computeFeatures(event, inputs);
    if (!isDeepStrictEqual(signal, features.get(id).signal)) throw err('export_not_faithful', `row ${id} does not recompute to the scored signals`);
    const label = labelOf.get(id) ?? null;
    const o = outcomeOf.get(id) ?? null;
    const yTruth = label && OBJECTIVE_PATTERNS.includes(label.pattern) ? 1 : 0;
    const yDispute = o && !o.coverage && o.category === 'fraud' && o.state === 'lost' ? 1 : 0;
    const y = yTruth || yDispute ? 1 : 0;
    stats.rows++;
    if (y) { stats.positives++; stats.positivesBySource[yTruth && yDispute ? 'both' : yTruth ? 'truth_only' : 'dispute_only']++; }
    if (!label && yDispute) stats.benignWithDisputeLabel++;
    rows.push({ split, seed, runId: plan.runId, checkoutId: id, ts: ev.value.ts, accountId: ev.value.buyerId, labelId: label?.labelId ?? null, pattern: label?.pattern ?? null, persona: personaOf.get(ev.value.buyerId) ?? null, coverage: o?.coverage === true, yTruth, yDispute, disputeState: o?.state ?? null, y, event, inputs, vector: toModelVector(signal) });
  }
  return { rows, stats };
}

export async function exportSplits({ outDir = DEFAULT_OUT_DIR, splits = TRAINING_SPLIT_NAMES, seedsOverride = {}, dataset = {}, log = console.log } = {}) {
  for (const s of splits) if (!TRAINING_SPLIT_NAMES.includes(s)) throw err('unknown_split', `unknown split ${s}`);
  const seedsOf = Object.fromEntries(splits.map(s => [s, [...(seedsOverride[s] ?? SPLITS[s].seeds)]]));
  for (const s of splits) for (const seed of seedsOf[s]) assertAllowed(seed);
  const owner = new Map();
  for (const s of splits) for (const seed of seedsOf[s]) {
    if (owner.has(seed)) throw err('split_integrity', `seed ${seed} is in ${owner.get(seed)} and ${s}: splits must be seed-disjoint`);
    owner.set(seed, s);
  }
  mkdirSync(outDir, { recursive: true });
  const manifest = {
    version: TRAINING_EXPORT_VERSION, featuresVersion: FEATURES_VERSION, featureIds: [...MODEL_FEATURE_IDS], missing: MODEL_MISSING,
    labelRule: `y = yTruth (${OBJECTIVE_PATTERNS.join(', ')}) OR yDispute (non-padded fraud-category chargeback lost under ${LABEL_DISPUTE_POLICY}, simulated issuer)`,
    dataset: { ...PAY_DATASET_DEFAULTS, ...dataset }, splits: {}
  };
  for (const s of splits) {
    const seeds = seedsOf[s];
    const file = path.join(outDir, `${s}.jsonl`);
    const out = createWriteStream(file);
    const done = new Promise((resolve, reject) => { out.on('error', reject); out.on('finish', resolve); });
    const totals = emptyStats();
    for (const seed of seeds) {
      const { rows, stats } = await exportSeed(seed, { split: s, anchor: SPLITS[s].anchor, dataset });
      for (const r of rows) out.write(JSON.stringify(r) + '\n');
      totals.rows += stats.rows; totals.positives += stats.positives; totals.benignWithDisputeLabel += stats.benignWithDisputeLabel;
      for (const k of Object.keys(totals.positivesBySource)) totals.positivesBySource[k] += stats.positivesBySource[k];
      log(`[export] ${s} seed ${seed}: ${stats.rows} rows, ${stats.positives} positive`);
    }
    out.end();
    await done;
    manifest.splits[s] = { seeds: [...seeds], anchor: SPLITS[s].anchor, file: `${s}.jsonl`, ...totals };
  }
  writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}
