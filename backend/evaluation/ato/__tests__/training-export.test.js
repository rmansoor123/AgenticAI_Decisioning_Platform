// Plan ATO-4 ruling 4: training data comes from seeded replays on the in-memory db (never a live table); every row's
// vector recomputes from its exported inputs (export_not_faithful otherwise); splits are disjoint by seller and whole
// campaign and strictly ordered in time; the files carry no identity values.
import { describe, it, expect, vi } from 'vitest';

const liveDb = vi.hoisted(() => ({ touched: 0 }));
vi.mock('../../../shared/common/database-factory.js', () => new Proxy({}, { get: () => { liveDb.touched++; throw new Error('live database factory touched'); } }));

import { mkdtempSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { computeFeatures } from '../../../agents/core/account-security/features.js';
import { toModelVector } from '../../../agents/core/account-security/model-vector.js';
import { exportSeed, writeTrainingExport, TRAINING_EXPORT_VERSION } from '../training-export.js';
import { TRAINING_SPLITS } from '../seeds.js';
import { TRAINING_DEFAULTS } from '../training-export.js';

const small = { sellers: 14, minutes: 36, historyDays: 6 }; // the ring needs a live window of >= 33 min (else the simulator skips it: window_too_short)

describe('exportSeed', () => {
  it('labels exactly the ground-truth events, includes the ring, and every row recomputes', async () => {
    const { rows, labels } = await exportSeed(9001, { split: 'train', anchor: '2026-10-11T12:00:00.000Z', ...small });
    expect(rows.length).toBeGreaterThan(100);
    const labelled = new Set(labels.flatMap(l => l.eventIds));
    for (const r of rows) {
      expect(r.label).toBe(labelled.has(r.eventId) ? 1 : 0);
      expect(r.attackType === null).toBe(r.label === 0);
      const { signal } = computeFeatures(r.event, r.inputs);
      expect(signal).toEqual(r.signal);
      expect(toModelVector(signal)).toEqual(r.vector);
    }
    expect(new Set(rows.filter(r => r.label).map(r => r.attackType))).toContain('takeover_ring');
    expect(rows.every(r => r.sellerId.startsWith('SLR-CAL-9001-'))).toBe(true);
    expect(labels.every(l => l.campaignId.includes('-9001-'))).toBe(true);
    expect(liveDb.touched).toBe(0); // the replay ran on its private in-memory db only
  }, 60000);
});

describe('writeTrainingExport', () => {
  it('writes one JSONL per split and a manifest whose counts match; splits are disjoint and time-ordered; no identity values', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'ato-export-'));
    const splits = { train: { seeds: [9011, 9015], anchor: TRAINING_SPLITS.train.anchor }, validation: { seeds: [9012], anchor: TRAINING_SPLITS.validation.anchor }, test: { seeds: [9013], anchor: TRAINING_SPLITS.test.anchor } };
    const manifest = await writeTrainingExport({ outDir, splits, maxSeeds: 1, ...small, log: () => {} });
    expect(manifest.version).toBe(TRAINING_EXPORT_VERSION);
    // the trainer compares the exported seeds with what the split lists (partial export detection without restating seeds.js)
    expect(manifest.splits.train.seeds).toEqual([9011]);
    expect(Object.fromEntries(Object.entries(manifest.splits).map(([n, s]) => [n, s.expectedSeeds]))).toEqual({ train: 2, validation: 1, test: 1 });
    const read = (s) => readFileSync(path.join(outDir, `${s}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const data = Object.fromEntries(['train', 'validation', 'test'].map(s => [s, read(s)]));
    for (const s of Object.keys(data)) {
      expect(data[s].length).toBe(manifest.splits[s].rows);
      expect(data[s].filter(r => r.label === 1).length).toBe(manifest.splits[s].positives);
    }
    for (const [s, seed] of [['train', 9011], ['validation', 9012], ['test', 9013]]) {
      const cs = new Set(data[s].map(r => r.campaignId).filter(Boolean));
      expect(cs.size).toBeGreaterThan(0);
      expect(new Set(data[s].map(r => r.sellerId)).size).toBeGreaterThan(0);
      expect(manifest.splits[s].positives).toBeGreaterThan(0);
      expect([...cs].every(c => c.includes(`-${seed}-`))).toBe(true);
    }
    const sellers = (s) => new Set(data[s].map(r => r.sellerId));
    const campaigns = (s) => new Set(data[s].map(r => r.campaignId).filter(Boolean));
    for (const [a, b] of [['train', 'validation'], ['train', 'test'], ['validation', 'test']]) {
      expect([...sellers(a)].filter(x => sellers(b).has(x))).toEqual([]);
      expect([...campaigns(a)].filter(x => campaigns(b).has(x))).toEqual([]);
    }
    const max = (s) => data[s].map(r => r.ts).sort().at(-1);
    const min = (s) => data[s].map(r => r.ts).sort()[0];
    expect(max('train') < min('validation')).toBe(true);
    expect(max('validation') < min('test')).toBe(true);
    const text = ['train', 'validation', 'test'].map(s => readFileSync(path.join(outDir, `${s}.jsonl`), 'utf8')).join('');
    expect(text).not.toMatch(/@example\.test|btok_|fp:[0-9a-f]|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\+1-555/);
    expect(existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
  }, 120000);
});

describe('export determinism and split anchors', () => {
  it('the same seed exports identically twice', async () => {
    const opts = { split: 'train', anchor: '2026-10-11T12:00:00.000Z', ...small };
    const a = await exportSeed(9021, opts);
    const b = await exportSeed(9021, opts);
    expect(b).toEqual(a);
  }, 60000);

  it('consecutive real split anchors are further apart than history plus window', () => {
    const order = ['train', 'validation', 'test'];
    const need = (TRAINING_DEFAULTS.historyDays * 24 * 60 + TRAINING_DEFAULTS.minutes) * 60000;
    for (let i = 1; i < order.length; i++) {
      const gap = Date.parse(TRAINING_SPLITS[order[i]].anchor) - Date.parse(TRAINING_SPLITS[order[i - 1]].anchor);
      expect(gap).toBeGreaterThan(need);
    }
  });
});
