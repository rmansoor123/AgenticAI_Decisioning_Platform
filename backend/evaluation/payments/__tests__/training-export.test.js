// Plan P4 rulings 4-6: faithful rows, truth + dispute labels, seed-disjoint whole campaigns, nothing live.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { exportSeed, exportSplits, TRAINING_EXPORT_VERSION, TRAINING_SPLIT_NAMES, ROW_FIELDS } from '../training-export.js';
import { runDisputeEpisode } from '../dispute-eval.js';
import { ROW_KEYS, ISSUER_KEYS } from '../parity-fixture.js';
import { MODEL_FEATURE_IDS } from '../../../agents/core/payment-risk/model-vector.js';
import { PAY_TRAINING_SPLITS, PAY_DATASET_DEFAULTS, PAY_DATASET_ANCHOR } from '../seeds.js';
import { main, USAGE } from '../training-export-cli.js';

// Isolation proof: any use of the live database factory during an export fails the test.
vi.mock('../../../shared/common/database-factory.js', async (orig) => ({ ...(await orig()), getDbOps: () => { throw new Error('live db touched'); }, initializeDb: () => { throw new Error('live db touched'); } }));

const SMALL = { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 };

describe('training export', () => {
  it('every row is faithful, labelled from truth and disputes, and carries no card token / last 4 / merchant', async () => {
    const { rows, stats } = await exportSeed(9801, { split: 'train', anchor: '2026-09-10T12:00:00.000Z', dataset: SMALL });
    expect(rows.length).toBeGreaterThan(50);
    for (const r of rows) {
      expect(r.vector).toHaveLength(MODEL_FEATURE_IDS.length);
      expect(r.y).toBe(r.yTruth || r.yDispute ? 1 : 0);
      if (r.pattern === 'friendly_fraud') expect(r.yTruth).toBe(0);
    }
    expect(rows.some(r => r.yTruth === 1)).toBe(true);
    expect(stats.positivesBySource).toHaveProperty('dispute_only');
    const text = JSON.stringify(rows.map(r => ({ event: r.event, inputs: r.inputs })));
    expect(text).not.toMatch(/ctok_|"last4"|SLR-PCAL|"merchantId"/);
  }, 120000);
  it('runDisputeEpisode reports outcomes per checkout; the default (no filter) metrics are unchanged by the new fields', async () => {
    const a = await runDisputeEpisode({ seed: 9801, policy: 'submit_manual', dataset: SMALL });
    expect(Array.isArray(a.outcomes)).toBe(true);
    expect(a.outcomes.length).toBe(a.rows.length);
    for (const o of a.outcomes) expect(Object.keys(o).sort()).toEqual(['category', 'checkoutId', 'coverage', 'decidedBy', 'state']);
    const b = await runDisputeEpisode({ seed: 9801, policy: 'submit_manual', dataset: SMALL, disputeFilter: () => false });
    expect(b.rows).toEqual([]);
    expect(b.planned).toBe(0);
  }, 120000);
  it('exportSplits writes the manifest and one JSONL per split under the given dir only', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pay-export-'));
    const m = await exportSplits({ outDir: dir, splits: ['train'], seedsOverride: { train: [9801] }, dataset: SMALL, log: () => {} });
    expect(m.version).toBe(TRAINING_EXPORT_VERSION);
    expect(m.featureIds).toEqual(MODEL_FEATURE_IDS);
    expect(m.splits.train.seeds).toEqual([9801]);
    expect(existsSync(path.join(dir, 'train.jsonl'))).toBe(true);
    const first = JSON.parse(readFileSync(path.join(dir, 'train.jsonl'), 'utf8').split('\n')[0]);
    expect(first.split).toBe('train');
  }, 120000);
  it('refuses a held-out or spent seed (never exported for training)', async () => {
    await expect(exportSplits({ outDir: mkdtempSync(path.join(tmpdir(), 'pay-export-')), splits: ['train'], seedsOverride: { train: [1701] }, log: () => {} })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    await expect(exportSplits({ outDir: mkdtempSync(path.join(tmpdir(), 'pay-export-')), splits: ['train'], seedsOverride: { train: [1601] }, log: () => {} })).rejects.toMatchObject({ code: 'seed_not_allowed' });
  });
});

describe('training export: labels, identity and split integrity', () => {
  let seedRows;
  let episode;
  beforeAll(async () => {
    seedRows = await exportSeed(9801, { split: 'train', anchor: '2026-09-10T12:00:00.000Z', dataset: SMALL });
    episode = await runDisputeEpisode({ seed: 9801, policy: 'submit_manual', dataset: { ...SMALL, anchor: '2026-09-10T12:00:00.000Z' } });
  }, 120000);

  it('yDispute is exactly the non-padded fraud-category chargebacks the real pipeline ended lost (submit_manual)', () => {
    const { rows, stats } = seedRows;
    const lost = new Set(episode.outcomes.filter(o => !o.coverage && o.category === 'fraud' && o.state === 'lost').map(o => o.checkoutId));
    expect(lost.size).toBeGreaterThan(0);
    expect(new Set(rows.filter(r => r.yDispute === 1).map(r => r.checkoutId))).toEqual(lost);
    // padded (coverage) chargebacks never make a positive on their own
    const padded = rows.filter(r => r.coverage);
    expect(padded.length).toBeGreaterThan(0);
    for (const r of padded) expect(r.yDispute).toBe(0);
    // stats agree with the rows
    expect(stats.rows).toBe(rows.length);
    expect(stats.positives).toBe(rows.filter(r => r.y === 1).length);
    expect(stats.positivesBySource.truth_only).toBe(rows.filter(r => r.yTruth && !r.yDispute).length);
    expect(stats.positivesBySource.dispute_only).toBe(rows.filter(r => !r.yTruth && r.yDispute).length);
    expect(stats.positivesBySource.both).toBe(rows.filter(r => r.yTruth && r.yDispute).length);
    expect(stats.benignWithDisputeLabel).toBe(rows.filter(r => r.labelId === null && r.yDispute).length);
  });

  it('friendly fraud is positive only through a lost dispute; every other pattern is positive by truth', () => {
    const { rows } = seedRows;
    const ff = rows.filter(r => r.pattern === 'friendly_fraud');
    expect(ff.length).toBeGreaterThan(0);
    for (const r of ff) expect(r.y).toBe(r.yDispute);
    for (const r of rows.filter(r => r.pattern && r.pattern !== 'friendly_fraud')) expect(r.yTruth).toBe(1);
    for (const r of rows.filter(r => r.pattern === null)) expect(r.yTruth).toBe(0);
  });

  it('rows carry exactly the documented fields; history rows only the fields features read', () => {
    const { rows } = seedRows;
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual([...ROW_FIELDS].sort());
      for (const [k, list] of Object.entries(r.inputs)) {
        if (k === 'linkage') continue;
        for (const h of list) {
          for (const f of Object.keys(h)) expect([...ROW_KEYS, 'issuer']).toContain(f);
          if (h.issuer) for (const f of Object.keys(h.issuer)) expect(ISSUER_KEYS).toContain(f);
        }
      }
    }
    expect(rows.some(r => Object.values(r.inputs).some(v => Array.isArray(v) && v.length))).toBe(true);
  });

  it('refuses a seed that appears in two splits (seed-disjoint splits) and an unknown split', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pay-export-'));
    await expect(exportSplits({ outDir: dir, splits: ['train', 'validation'], seedsOverride: { train: [9801], validation: [9801] }, dataset: SMALL, log: () => {} })).rejects.toMatchObject({ code: 'split_integrity' });
    await expect(exportSplits({ outDir: dir, splits: ['holdout'], log: () => {} })).rejects.toMatchObject({ code: 'unknown_split' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('exportSeed itself refuses a held-out, benchmark or spent seed', async () => {
    for (const seed of [1401, 1501, 1706, 1801]) await expect(exportSeed(seed, { split: 'train', anchor: PAY_DATASET_ANCHOR, dataset: SMALL })).rejects.toMatchObject({ code: 'seed_not_allowed' });
  });

  it('the default splits are seed-disjoint and each split starts strictly after the previous one ends', () => {
    expect(TRAINING_SPLIT_NAMES).toEqual(['train', 'validation', 'test', 'calibration']);
    const all = [...PAY_TRAINING_SPLITS.train.seeds, ...PAY_TRAINING_SPLITS.validation.seeds, ...PAY_TRAINING_SPLITS.test.seeds];
    expect(new Set(all).size).toBe(all.length);
    const span = (PAY_DATASET_DEFAULTS.historyDays * 1440 + PAY_DATASET_DEFAULTS.minutes) * 60000;
    const order = [PAY_TRAINING_SPLITS.train.anchor, PAY_TRAINING_SPLITS.validation.anchor, PAY_TRAINING_SPLITS.test.anchor, PAY_DATASET_ANCHOR].map(Date.parse);
    for (let i = 1; i < order.length; i++) expect(order[i] - span).toBeGreaterThan(order[i - 1]);
  });

  it('the CLI prints usage and rejects unknown flags without exporting', async () => {
    const lines = [];
    expect(await main(['--help'], { log: (l) => lines.push(l) })).toBe(0);
    expect(lines).toEqual([USAGE]);
    await expect(main(['--seeds', '1701'], { log: () => {} })).rejects.toMatchObject({ code: 'bad_flag' });
  });
});
