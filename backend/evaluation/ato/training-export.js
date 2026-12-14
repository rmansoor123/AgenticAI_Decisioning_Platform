// backend/evaluation/ato/training-export.js
/**
 * Offline training export for ato-risk-v1 (plan ATO-4 ruling 4). Each seed is replayed through the REAL ingestion on a
 * private in-memory db (replay.js); every scored event's normalized event and gathered inputs are captured at score time,
 * tokenised (ids and IPs -> placeholders) and checked to recompute to the captured signals (export_not_faithful otherwise).
 * Labels come from the plan's ground truth (this tree may read it). Nothing touches Postgres, Kafka, Redis or an LLM.
 * Files are written under backend/ml-training/ato/data/ (gitignored) for the Python trainer.
 */
import { mkdirSync, writeFileSync, createWriteStream } from 'fs';
import path from 'path';
import { computeFeatures, FEATURES_VERSION, SCORED_TYPES } from '../../agents/core/account-security/features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING, toModelVector } from '../../agents/core/account-security/model-vector.js';
import { ALL_CAMPAIGN_TYPES } from '../../services/ato/simulator/plan.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { replayPlan } from './replay.js';
import { planFor } from './datasets.js';
import { exportEvent, exportInputs, tokenizeCase } from './parity-fixture.js';
import { TRAINING_SPLITS } from './seeds.js';

export const TRAINING_EXPORT_VERSION = 'ato-training-export-v1';
export const TRAINING_DEFAULTS = Object.freeze({ sellers: 30, minutes: 60, historyDays: 14 });

export async function exportSeed(seed, { split, anchor, sellers = TRAINING_DEFAULTS.sellers, minutes = TRAINING_DEFAULTS.minutes, historyDays = TRAINING_DEFAULTS.historyDays }) {
  const plan = planFor(seed, { sellers, minutes, historyDays, anchor, campaigns: ALL_CAMPAIGN_TYPES });
  const features = new Map();
  const captured = new Map();
  await replayPlan({ plan, weights: ATO_WEIGHTS, capture: (id, f) => features.set(id, f), captureInputs: (id, inputs, normalized) => captured.set(id, { event: normalized, inputs }) });
  const labelOf = new Map();
  for (const l of plan.labels) for (const id of l.eventIds) labelOf.set(id, l);
  const rows = [];
  for (const e of plan.events) {
    if (!SCORED_TYPES.has(e.type) || !features.has(e.eventId)) continue;
    const { event, inputs } = captured.get(e.eventId);
    const t = tokenizeCase({ event: exportEvent(event), inputs: exportInputs(inputs) });
    const { signal } = computeFeatures(t.event, t.inputs);
    if (JSON.stringify(signal) !== JSON.stringify(features.get(e.eventId).signal)) {
      throw Object.assign(new Error(`row ${e.eventId} does not recompute to the scored signals`), { code: 'export_not_faithful' });
    }
    const l = labelOf.get(e.eventId) ?? null;
    rows.push({
      split, seed, eventId: e.eventId, sellerId: e.sellerId, labelId: l?.labelId ?? null, campaignId: l?.campaignId ?? null, attackType: l?.attackType ?? null,
      label: l ? 1 : 0, type: e.type, ts: e.ts, event: t.event, inputs: t.inputs, signal, vector: toModelVector(signal)
    });
  }
  return { rows, labels: plan.labels, events: plan.events.length };
}

export async function writeTrainingExport({ outDir, splits = TRAINING_SPLITS, maxSeeds = Infinity, log = console.log, ...opts }) {
  mkdirSync(outDir, { recursive: true });
  const manifest = { version: TRAINING_EXPORT_VERSION, featuresVersion: FEATURES_VERSION, modelFeatureIds: [...MODEL_FEATURE_IDS], missing: MODEL_MISSING, splits: {} };
  for (const [name, { seeds, anchor }] of Object.entries(splits)) {
    const file = path.join(outDir, `${name}.jsonl`);
    const out = createWriteStream(file, { encoding: 'utf8' });
    let streamError = null;
    out.on('error', (err) => { streamError = Object.assign(new Error(`export write failed: ${err.code || 'io_error'}`), { code: 'export_write_failed' }); });
    const s = { seeds: [], expectedSeeds: seeds.length, anchor, rows: 0, positives: 0, labels: {} }; // the trainer refuses seeds.length < expectedSeeds (partial) unless --allow-partial
    for (const seed of seeds.slice(0, maxSeeds)) {
      const { rows, labels } = await exportSeed(seed, { split: name, anchor, ...opts });
      if (streamError) throw streamError;
      out.write(rows.map(r => `${JSON.stringify(r)}\n`).join(''));
      s.seeds.push(seed);
      s.rows += rows.length;
      s.positives += rows.filter(r => r.label === 1).length;
      for (const l of labels) s.labels[l.attackType] = (s.labels[l.attackType] || 0) + 1;
      log(`[export] ${name} seed ${seed}: ${rows.length} rows`);
    }
    await new Promise((resolve) => out.end(() => resolve()));
    if (streamError) throw streamError;
    manifest.splits[name] = s;
  }
  writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
  return manifest;
}
