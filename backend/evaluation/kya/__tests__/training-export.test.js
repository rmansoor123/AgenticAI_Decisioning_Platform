// plan K3 Task 6: the training export of kya-risk-v1, on small seeds that belong to no set. Which seeds it takes, what a row holds,
// what counts as a positive, and that no two splits share anything.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { createHash } from 'crypto';
import { tmpdir } from 'os';
import path from 'path';
import { EXPORT_ANCHORS, ROW_FIELDS, SPLIT_NAMES, assertExportSeeds, exportSeed, exportSplits, main, ruleMarksOf, targetOf } from '../training-export.js';
import { SIMULATOR_FREEZE, assertSimulatorFrozen } from '../simulator-freeze.js';
import * as S from '../seeds.js';
import { BEHAVIOUR_FEATURE_IDS, BEHAVIOUR_VERSION, toVector } from '../../../agents/core/agent-identity/behaviour-features.js';
import { COMMERCE_LOOKALIKES, FARM_KINDS } from '../../../services/kya/simulator/commerce-world.js';
import { keyOf, rowsOf } from '../../../agents/core/agent-identity/__tests__/behaviour-helpers.js';

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const REAL = { train: S.KYA_TRAIN_SEEDS, validation: S.KYA_VALIDATION_SEEDS, test: S.KYA_TEST_SEEDS, calibration: S.KYA_CALIBRATION_SEEDS };

describe('the seeds', () => {
  it('are the four sets of the plan, each for its own split and complete', () => {
    expect(assertExportSeeds(REAL)).toEqual(REAL);
    expect(SPLIT_NAMES).toEqual(['train', 'validation', 'test', 'calibration']);
    expect(() => assertExportSeeds({ ...REAL, train: S.KYA_TRAIN_SEEDS.slice(1) })).toThrow('seeds_not_the_split');
    expect(() => assertExportSeeds({ ...REAL, train: S.KYA_TEST_SEEDS, test: S.KYA_TRAIN_SEEDS })).toThrow('seeds_not_the_split');
    expect(() => assertExportSeeds({ train: S.KYA_TRAIN_SEEDS })).toThrow('seeds_not_the_split');
  });
  it('held-out, benchmark, parity, spent and seen seeds are refused, as a set and as a sample', () => {
    const never = [...range(1900, 1959), ...range(2000, 2099), ...range(2180, 2199), ...range(2200, 2239), ...range(2300, 2339), ...range(3301, 3306), ...range(3701, 3706), 3590, ...range(3201, 3206)];
    for (const seed of never) for (const sample of [true, false]) expect(() => assertExportSeeds({ train: [seed], validation: [1702], test: [1703], calibration: [1704] }, { sample }), `${seed}`).toThrow('seed_not_allowed');
  });
  it('a sample takes only seeds below 1900, each once', () => {
    expect(assertExportSeeds({ train: [1701], validation: [1702], test: [1703], calibration: [1704] }, { sample: true })).toBeTruthy();
    for (const seed of [1960, 2150, 3101, 3501, 9999, -1, 1.5, '1701']) expect(() => assertExportSeeds({ train: [seed], validation: [1702], test: [1703], calibration: [1704] }, { sample: true }), `${seed}`).toThrow('seed_not_allowed');
    expect(() => assertExportSeeds({ train: [1701], validation: [1701], test: [1703], calibration: [1704] }, { sample: true })).toThrow('split_integrity');
  });
  it('one seed alone is guarded as well: never a reserved one, and only for its own split', async () => {
    for (const seed of [3301, 3306, 3701, 3590, 3201, 1900, 2200, 2339]) for (const split of SPLIT_NAMES) await expect(exportSeed(seed, split), `${seed}`).rejects.toThrow('seed_not_allowed');
    for (const [seed, split] of [[3501, 'test'], [4001, 'validation'], [3551, 'train'], [3101, 'train'], [3541, 'calibration'], [3060, 'train'], [4081, 'train'], [1960, 'train'], [-1, 'train'], [1.5, 'train'], ['1701', 'train'], [undefined, 'train']]) await expect(exportSeed(seed, split), `${seed} ${split}`).rejects.toThrow('seed_not_the_split');
    for (const split of ['held_out', undefined, 'toString']) await expect(exportSeed(1701, split)).rejects.toThrow('split_unknown');
  });
  it('the command refuses before it writes', async () => {
    const out = path.join(tmpdir(), `kya-never-${process.pid}`);
    await expect(main(['--sample', '0', '--out', out], { log: () => {} })).rejects.toThrow('sample_invalid');
    await expect(main(['--sample', '2'], { log: () => {} })).rejects.toThrow('sample_needs_out');
    await expect(main(['--seeds', '3301'], { log: () => {} })).rejects.toThrow();
    expect(existsSync(out)).toBe(false);
  });
});

describe('the frozen simulator', () => {
  it('is the one the hashes name; any other is refused', () => {
    expect(Object.keys(SIMULATOR_FREEZE)).toHaveLength(8);
    expect(assertSimulatorFrozen()).toBe(SIMULATOR_FREEZE);
    const [file] = Object.keys(SIMULATOR_FREEZE);
    expect(() => assertSimulatorFrozen({ [file]: '0'.repeat(64) })).toThrow('simulator_changed');
    expect(() => assertSimulatorFrozen({ 'services/kya/simulator/nothing.js': '0'.repeat(64) })).toThrow('simulator_changed');
  });
});

describe('the target', () => {
  it('needs the class and a farm kind; a row of the plan below has none', () => {
    for (const kind of FARM_KINDS) expect(targetOf({ class: 'malicious_operator', kind, groupId: 'g' })).toBe(1);
    expect(targetOf({ class: 'malicious_operator', kind: 'setup', groupId: null })).toBe(0);
    expect(targetOf({ class: 'benign', kind: 'office', groupId: 'g' })).toBe(0);
    expect(targetOf({ class: 'benign', kind: 'normal', groupId: null })).toBe(0);   // also when its operator serves a farm
    expect(targetOf({ class: 'malicious_operator', kind: 'normal' })).toBeNull();
  });
});

describe('what the rule alone says of a checkout', () => {
  it('at the interval of the farm job', () => {
    const anchorMs = Date.parse(S.KYA_EVAL_ANCHOR); const at = (min) => new Date(anchorMs + min * 60000).toISOString();
    const rows = rowsOf('t', 12, i => ({ principal: `p${i % 4}`, instrument: `i${i}`, device: 'd', declined: i % 2 === 0 })).map((r, i) => ({ ...r, behaviourId: `b${i}`, ts: at(61 + i / 10) }));
    const later = { ...rows[0], behaviourId: 'later', ts: at(66) };   // the job ran at minute 65
    expect(ruleMarksOf([...rows, later], { anchorMs }).get('later')).toEqual({ now: true, ever: true });
  });
  it('`now`: its buyer was in a farm that an earlier tick found; `ever`: some tick found them', () => {
    const anchorMs = Date.parse(S.KYA_EVAL_ANCHOR); const at = (min) => new Date(anchorMs + min * 60000).toISOString();
    const rows = rowsOf('t', 12, i => ({ principal: `p${i % 4}`, instrument: `i${i}`, device: 'd', declined: i % 2 === 0 })).map((r, i) => ({ ...r, behaviourId: `b${i}`, ts: at(60 + i * 5) }));
    const marks = ruleMarksOf(rows, { anchorMs, everyMinutes: 15 });
    expect(rows.every(r => marks.get(r.behaviourId).ever)).toBe(true);
    const now = rows.map(r => marks.get(r.behaviourId).now);
    expect([now[0], now.at(-1)]).toEqual([false, true]);
    const other = { ...rows[0], behaviourId: 'x', principalKey: keyOf('principal', 'alone'), deviceKey: keyOf('device', 'own'), instrumentKey: keyOf('instrument', 'own'), destinationKey: keyOf('destination', 'own') };
    expect(ruleMarksOf([other, ...rows], { anchorMs, everyMinutes: 15 }).get('x')).toEqual({ now: false, ever: false });
  });
});

describe('an export of four small seeds', () => {
  let dir; let manifest; let rows;
  const seeds = { train: [1701], validation: [1702], test: [1703], calibration: [1704] };
  const linesOf = (s) => readFileSync(path.join(dir, manifest.splits[s].file), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'kya-export-'));
    manifest = await exportSplits({ outDir: dir, seeds, sample: true, log: () => {} });
    rows = Object.fromEntries(SPLIT_NAMES.map(s => [s, linesOf(s)]));
  }, 120000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('the manifest says what it was made from, and that it is a sample', () => {
    expect(manifest).toMatchObject({ version: 'kya-training-export-v1', sample: true, featuresVersion: BEHAVIOUR_VERSION, featureIds: BEHAVIOUR_FEATURE_IDS, missing: -1, farmKinds: FARM_KINDS, lookalikeKinds: COMMERCE_LOOKALIKES, simulator: SIMULATOR_FREEZE });
    expect(Object.keys(manifest.featureConfig)).toEqual(['smallAmountCents', 'windowMinutes']);
    expect(JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'))).toEqual(manifest);
    for (const s of SPLIT_NAMES) {
      const m = manifest.splits[s];
      expect(m).toMatchObject({ seeds: seeds[s], anchor: EXPORT_ANCHORS[s], rows: rows[s].length, positives: rows[s].filter(r => r.y === 1).length, base: rows[s].filter(r => r.y === null).length });
      expect(m.sha256).toBe(createHash('sha256').update(readFileSync(path.join(dir, m.file))).digest('hex'));
      expect(m.positives).toBeGreaterThan(50); expect(m.base).toBeGreaterThan(50);
    }
  });
  it('a row has exactly the listed fields; its vector is that of the features the live observer stored', () => {
    for (const r of Object.values(rows).flat()) {
      expect(Object.keys(r)).toEqual(ROW_FIELDS);
      expect(Object.keys(r.features)).toEqual(BEHAVIOUR_FEATURE_IDS);   // no count that only a group has, no operator, no reputation
      expect(r.vector).toEqual(toVector(r.features));
    }
    expect(rows.train.some(r => r.vector.includes(-1))).toBe(true);
  });
  it('rows are in order of time, inside a split and from one split to the next', () => {
    const all = SPLIT_NAMES.map(s => rows[s].map(r => r.ts));
    for (const ts of all) expect(ts).toEqual([...ts].sort());
    for (let i = 1; i < all.length; i++) expect(all[i - 1].at(-1) < all[i][0]).toBe(true);
  });
  it('no two splits share a seed, run, operator, buyer or checkout', () => {
    for (const field of ['seed', 'runId', 'operatorId', 'principalKey', 'checkoutId']) {
      const sets = SPLIT_NAMES.map(s => new Set(rows[s].map(r => r[field]).filter(v => v !== null)));
      expect(sets.every(x => x.size > 0)).toBe(true);
      expect(new Set(sets.flatMap(x => [...x])).size, field).toBe(sets.reduce((n, x) => n + x.size, 0));
    }
  });
  it('farms are positive, everybody else is not, the plan below has no target; honest people at a farm\'s operator are marked', () => {
    for (const r of Object.values(rows).flat()) expect(r.y, r.kind).toBe(r.kind === 'base' ? null : FARM_KINDS.includes(r.kind) ? 1 : 0);
    const honest = rows.train.filter(r => r.y === 0);
    expect(honest.some(r => r.atFarmOperator)).toBe(true); expect(honest.some(r => !r.atFarmOperator)).toBe(true);
    expect(rows.train.filter(r => r.y === 1).every(r => r.atFarmOperator)).toBe(true);
    expect(rows.train.some(r => r.ruleEver && r.y === 1)).toBe(true);
    expect(rows.train.every(r => r.ruleEver || !r.ruleNow)).toBe(true);
  });
});
