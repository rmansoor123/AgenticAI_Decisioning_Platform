// backend/evaluation/kya/training-export.js — the training data of kya-risk-v1 (plan K3 Task 6; free, offline):
//   npm run kya:export-training [-- --out <dir>]                 the four splits of the plan -> ml-training/kya/data/ (gitignored)
//   npm run kya:export-training -- --sample <n> --out <dir>      n small seeds per split, to try the commands; the trainer refuses it as training data
//   npm run kya:export-training -- --parity-fixture              writes ml-training/kya/fixtures/vector-parity.json again
// Each seed is replayed through the real ingress, verification, Payments and observer. A row holds the features as the observer STORED
// them at that checkout, never the farm job's recomputed ones: what is unknown live is missing here too. The replay is settled, so every
// row is complete, and live an incomplete one is not scored (observer.js).
// The model's input is `vector` alone. The other fields are for splitting and reporting; the loader refuses them as input. This
// file reads labels (label wall: evaluation/kya and ml-training/kya only).
import { createHash } from 'crypto';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { BEHAVIOUR_FEATURE_IDS, BEHAVIOUR_VERSION, toVector } from '../../agents/core/agent-identity/behaviour-features.js';
import { detectFarms, farmConfigOf } from '../../agents/core/agent-identity/farm-detect.js';
import { featureConfigOf } from '../../services/kya/model/model-meta.js';
import { TICK_EVERY_MS } from '../../services/kya/farms/service.js';
import { COMMERCE_LOOKALIKES, COMMERCE_SPAN_MS, FARM_KINDS } from '../../services/kya/simulator/commerce-world.js';
import { simRunIdFor } from '../../services/kya/simulator/ids.js';
import { planK2Run } from '../../services/kya/simulator/plan-k2.js';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { labelOf, loadRuleConfigs } from './farm-dev.js';
import { replayKyaPlan } from './replay.js';
import { assertSimulatorFrozen } from './simulator-freeze.js';
import {
  KYA_CALIBRATION_SEEDS, KYA_EVAL_ANCHOR, KYA_HELD_OUT_K2_SEEDS, KYA_K3_BENCHMARK_SEEDS, KYA_K3_HELD_OUT_SEEDS, KYA_K3_SEEN_SEEDS, KYA_PARITY_SEED, KYA_TEST_SEEDS, KYA_TRAIN_SEEDS, KYA_VALIDATION_SEEDS
} from './seeds.js';

export const EXPORT_VERSION = 'kya-training-export-v1';
export const DEFAULT_OUT_DIR = fileURLToPath(new URL('../../ml-training/kya/data/', import.meta.url));
export const PARITY_FIXTURE = fileURLToPath(new URL('../../ml-training/kya/fixtures/vector-parity.json', import.meta.url));
/** The fields of a row, in this order. `y`: 1 farm, 0 honest, null a checkout of the plan under the commerce plan (kind `base`). `atFarmOperator`:
 *  its operator serves a farm. `ruleNow`, `ruleEver`: ruleMarksOf. */
export const ROW_FIELDS = Object.freeze(['split', 'seed', 'runId', 'checkoutId', 'ts', 'operatorId', 'principalKey', 'groupId', 'kind', 'y', 'atFarmOperator', 'ruleNow', 'ruleEver', 'features', 'vector']);
const SPLITS = Object.freeze({ train: KYA_TRAIN_SEEDS, validation: KYA_VALIDATION_SEEDS, test: KYA_TEST_SEEDS, calibration: KYA_CALIBRATION_SEEDS });
export const SPLIT_NAMES = Object.freeze(Object.keys(SPLITS));
/** A run lasts two days: a week between the splits keeps every row of one before every row of the next. */
const WEEKS_BEFORE = Object.freeze({ train: 3, validation: 2, test: 1, calibration: 0 });
export const EXPORT_ANCHORS = Object.freeze(Object.fromEntries(SPLIT_NAMES.map(s => [s, new Date(Date.parse(KYA_EVAL_ANCHOR) - WEEKS_BEFORE[s] * 7 * 24 * 3600e3).toISOString()])));
const NEVER = new Set([...KYA_K3_SEEN_SEEDS, ...KYA_K3_HELD_OUT_SEEDS, ...KYA_K3_BENCHMARK_SEEDS, KYA_PARITY_SEED, ...KYA_HELD_OUT_K2_SEEDS]);
/** Seeds below this belong to no set. */
const SAMPLE_BELOW = 1900;
const SAMPLE_FROM = 1701;
const SAMPLE_MAX = 10;
const PARITY = Object.freeze({ seed: 1700, rows: 50 });
const MIN = 60000;
/** As the live farm job: what the rule could know at a checkout depends on it. */
const RULE_EVERY_MINUTES = TICK_EVERY_MS / MIN;
const fault = (code) => Object.assign(new Error(code), { code });

/** { split: seeds } when it may be exported: exactly the sets of the plan, or for a sample small seeds that belong to none. */
export function assertExportSeeds(seeds, { sample = false } = {}) {
  const all = SPLIT_NAMES.flatMap(s => seeds[s] ?? []);
  if (all.some(s => NEVER.has(s))) throw fault('seed_not_allowed');
  if (sample && !all.every(s => Number.isInteger(s) && s >= 0 && s < SAMPLE_BELOW)) throw fault('seed_not_allowed');
  if (new Set(all).size !== all.length) throw fault('split_integrity');
  if (!SPLIT_NAMES.every(s => seeds[s]?.length > 0 && (sample || (seeds[s].length === SPLITS[s].length && SPLITS[s].every(x => seeds[s].includes(x)))))) throw fault('seeds_not_the_split');
  return seeds;
}

/** One seed on its own, for whoever calls: never a reserved one; of the named split, or one that belongs to no set. */
function assertSplitSeed(seed, split) {
  if (NEVER.has(seed)) throw fault('seed_not_allowed');
  if (!SPLIT_NAMES.includes(split)) throw fault('split_unknown');
  if (!SPLITS[split].includes(seed) && !(Number.isInteger(seed) && seed >= 0 && seed < SAMPLE_BELOW)) throw fault('seed_not_the_split');
}

/** 1: a checkout of a farm; 0: any other of the commerce plan, honest people at a farm's operator included; null: of the plan under it. */
export const targetOf = (label) => (label.groupId === undefined ? null : Number(label.class === 'malicious_operator' && FARM_KINDS.includes(label.kind)));

/** What the farm rule alone says of each checkout, by behaviour id. `now`: a tick before the checkout had found a farm with its buyer, which
 *  is what the rule could know then; `ever`: some tick of the 48 hours did, which is what it knows in the end. `rows` with `declined`. */
export function ruleMarksOf(rows, { anchorMs, everyMinutes = RULE_EVERY_MINUTES }) {
  const { farm, behaviour } = loadRuleConfigs();
  const config = farmConfigOf(farm, behaviour);
  const who = (operatorId, principalKey) => `${operatorId}|${principalKey}`;
  const foundAt = new Map();
  for (let at = everyMinutes * MIN; at <= COMMERCE_SPAN_MS; at += everyMinutes * MIN) {
    for (const f of detectFarms({ rows, config, nowIso: new Date(anchorMs + at).toISOString() }).farms) {
      for (const m of f.members) if (!foundAt.has(who(f.operatorId, m))) foundAt.set(who(f.operatorId, m), anchorMs + at);
    }
  }
  return new Map(rows.map((r) => {
    const at = foundAt.get(who(r.operatorId, r.principalKey));
    return [r.behaviourId, { now: at !== undefined && at <= Date.parse(r.ts), ever: at !== undefined }];
  }));
}

/** One seed on the live path -> { plan, replay }. A checkout that Payments refused or the observer did not complete would be missing silently. */
async function replaySeed(seed, split) {
  assertSplitSeed(seed, split);
  const anchorMs = Date.parse(EXPORT_ANCHORS[split]);
  const plan = planK2Run({ runId: simRunIdFor(seed, anchorMs), seed, minutes: 10, commerce: {} });
  const replay = await replayKyaPlan(plan, { anchorMs, k2: true, payments: true });
  if (replay.payProblems.length || !replay.behaviour.length || replay.behaviour.some(b => b.status !== 'ok' || b.codes.length)) throw fault('replay_incomplete');
  return { plan, replay, anchorMs };
}
const featuresOf = (row) => Object.fromEntries(BEHAVIOUR_FEATURE_IDS.map(id => [id, row.features[id]]));

export async function exportSeed(seed, split) {
  const { plan, replay, anchorMs } = await replaySeed(seed, split);
  const stepOf = new Map(replay.outcomes.map(o => [o.requestId, o.stepId]));
  const labels = new Map(plan.labels.map(l => [l.stepId, l]));
  const marks = ruleMarksOf(labelOf(plan, replay).map(l => l.row), { anchorMs });
  const rows = replay.behaviour.map((b) => {
    const label = labels.get(stepOf.get(b.requestId));
    const y = targetOf(label);
    const { now, ever } = marks.get(b.behaviourId);
    const features = featuresOf(b);
    return { split, seed, runId: plan.runId, checkoutId: b.checkoutId, ts: b.ts, operatorId: b.operatorId, principalKey: b.principalKey, groupId: label.groupId ?? null, kind: y === null ? 'base' : label.kind, y, ruleNow: now, ruleEver: ever, features, vector: toVector(features) };
  });
  const farmOperators = new Set(rows.filter(r => r.y === 1).map(r => r.operatorId));
  return rows.map((r) => { const full = { ...r, atFarmOperator: farmOperators.has(r.operatorId) }; return Object.fromEntries(ROW_FIELDS.map(f => [f, full[f]])); });
}

/** Writes a file per split and then the manifest, which holds their hashes: an export that failed has none. */
export async function exportSplits({ outDir = DEFAULT_OUT_DIR, seeds = SPLITS, sample = false, log = console.log } = {}) {
  assertExportSeeds(seeds, { sample });
  const simulator = assertSimulatorFrozen();
  mkdirSync(outDir, { recursive: true });
  rmSync(path.join(outDir, 'manifest.json'), { force: true });
  const manifest = {
    version: EXPORT_VERSION, sample, featuresVersion: BEHAVIOUR_VERSION, featureIds: [...BEHAVIOUR_FEATURE_IDS], missing: toVector(null)[0], featureConfig: featureConfigOf(loadRuleConfigs().behaviour),
    farmKinds: [...FARM_KINDS], lookalikeKinds: [...COMMERCE_LOOKALIKES], simulator, splits: {}
  };
  for (const split of SPLIT_NAMES) {
    const rows = [];
    for (const seed of seeds[split]) {
      const own = await exportSeed(seed, split);
      rows.push(...own);
      log(`[export] ${split} seed ${seed}: ${own.length} rows, ${own.filter(r => r.y === 1).length} of farms, ${own.filter(r => r.y === null).length} base`);
    }
    rows.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.checkoutId.localeCompare(b.checkoutId)));
    const text = rows.map(r => `${JSON.stringify(r)}\n`).join('');
    writeFileSync(path.join(outDir, `${split}.jsonl`), text);
    manifest.splits[split] = { seeds: [...seeds[split]], anchor: EXPORT_ANCHORS[split], file: `${split}.jsonl`, rows: rows.length, positives: rows.filter(r => r.y === 1).length, base: rows.filter(r => r.y === null).length, sha256: createHash('sha256').update(text).digest('hex') };
  }
  writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Rows of a small seed as the observer stores them: the first of each pattern of missing values, then evenly spread ones. */
export async function parityFixture() {
  const { replay } = await replaySeed(PARITY.seed, 'calibration');
  const all = replay.behaviour.map(b => ({ features: b.features, vector: toVector(b.features) }));
  const patternOf = (r) => r.vector.map(v => (v === -1 ? 'x' : '.')).join('');
  const first = all.filter((r, i) => all.findIndex(o => patternOf(o) === patternOf(r)) === i).slice(0, PARITY.rows);
  const rest = all.filter(r => !first.includes(r));
  const more = PARITY.rows - first.length;
  return { featuresVersion: BEHAVIOUR_VERSION, featureIds: [...BEHAVIOUR_FEATURE_IDS], rows: [...first, ...Array.from({ length: more }, (_, i) => rest[Math.floor((i * rest.length) / more)])] };
}

export async function main(argv, { log = console.log } = {}) {
  const flags = parseFlags(argv, { out: 'value', sample: 'value', 'parity-fixture': 'boolean' });
  if (flags.help) { log('usage: npm run kya:export-training -- [--out <dir>] | --sample <1-10> --out <dir> | --parity-fixture'); return 0; }
  const { values: v } = flags;
  if (v['parity-fixture']) {
    mkdirSync(path.dirname(PARITY_FIXTURE), { recursive: true });
    writeFileSync(PARITY_FIXTURE, `${JSON.stringify(await parityFixture(), null, 1)}\n`);
    log(`[export] ${path.relative(process.cwd(), PARITY_FIXTURE)}`);
    return 0;
  }
  const n = v.sample === undefined ? null : Number(v.sample);
  if (n !== null && !(Number.isInteger(n) && n >= 1 && n <= SAMPLE_MAX)) throw fault('sample_invalid');
  if (n !== null && !v.out) throw fault('sample_needs_out');
  const seeds = n === null ? SPLITS : Object.fromEntries(SPLIT_NAMES.map((s, i) => [s, Array.from({ length: n }, (_, k) => SAMPLE_FROM + i * n + k)]));
  const { splits } = await exportSplits({ ...(v.out ? { outDir: path.resolve(v.out) } : {}), seeds, sample: n !== null, log });
  log(`[export] done: ${Object.entries(splits).map(([s, m]) => `${s} ${m.rows} rows / ${m.positives} of farms / ${m.base} base`).join('; ')}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => { console.error(`kya:export-training failed: ${err.code ?? err.message}`); process.exitCode = 1; });
