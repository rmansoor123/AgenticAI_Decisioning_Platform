import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildModelCards, MODEL_SOURCES, readModelCardFile } from '../model-cards.js';

const reg = (rows) => ({ list: vi.fn(async () => rows) });
describe('model cards (plan e ruling 21)', () => {
  it('covers the five registries and the circuit breaker; merges whitelisted model_card.json fields; fails soft', async () => {
    expect(MODEL_SOURCES.map(s => s.kind)).toEqual(['classifier', 'probes', 'probes_7b', 'steering', 'sae']);
    const probeRows = [{ modelId: 'SPRB-1', name: 'safety-whitebox-probes', type: 'SAFETY_PROBE', version: 'v', status: 'PRODUCTION', metrics: { golden: { macroF1: 0.8 } }, trainingData: { trainCount: 10 }, artifacts: { modelCard: 'backend/safety-lab/models/probes/SPRB-1/model_card.json' }, promotion: { promote: true } }];
    const sources = MODEL_SOURCES.map(s => ({ ...s, registry: s.kind === 'probes' ? reg(probeRows) : s.kind === 'sae' ? { list: async () => { throw new Error('db down'); } } : reg([]) }));
    const readCard = vi.fn((rel) => (rel.includes('SPRB-1') ? { modelId: 'SPRB-1', labels: ['TS-AGENT-JAILBREAK'], trainCount: 2381, datasetId: 'e9ac', secretPath: '/Users/x', probes: { big: true } } : null));
    const listReports = vi.fn(async () => [{ reportId: 'SLR-1', kind: 'circuit_breaker', createdAt: '2026-12-11T00:00:00Z', summary: { modelId: 'SCBR-1', verdict: 'no clear gain', experimental: true, served: false }, metrics: { training: { rank: 16, steps: 150, loss: { x: 1 } } } }]);
    const out = await buildModelCards({ getDb: () => ({}), sources, readCard, listReports, now: () => 'T' });
    const probe = out.cards.find(c => c.modelId === 'SPRB-1');
    expect(probe).toMatchObject({ kind: 'probes', status: 'PRODUCTION', metrics: { golden: { macroF1: 0.8 } }, details: { labels: ['TS-AGENT-JAILBREAK'], trainCount: 2381, datasetId: 'e9ac' }, missing: [] });
    expect(probe.details).not.toHaveProperty('secretPath');
    expect(probe.details).not.toHaveProperty('probes');
    expect(out.cards.find(c => c.kind === 'circuit_breaker')).toMatchObject({ modelId: 'SCBR-1', status: 'EXPERIMENTAL (never served)', reportId: 'SLR-1', metrics: { verdict: 'no clear gain' }, details: { rank: 16, steps: 150 } });
    expect(out.unavailable).toEqual([{ kind: 'sae', reason: 'registry unavailable' }]);
  });

  it('a missing or unreadable model_card.json goes to missing[], and registry-supplied paths are never read', async () => {
    const sources = [{ ...MODEL_SOURCES[0], registry: reg([{ modelId: 'SCLF-1', status: 'SHADOW', metrics: {}, artifacts: { modelCard: '../../etc/passwd' } }, { modelId: 'SCLF-2', status: 'SHADOW' }, { modelId: '../../evil', status: 'SHADOW', metrics: {} }]) }];
    const readCard = vi.fn(() => { throw new Error('ENOENT'); });
    const out = await buildModelCards({ getDb: () => ({}), sources, readCard, listReports: async () => [], now: () => 'T' });
    expect(out.cards.map(c => [c.modelId, c.missing])).toEqual([['SCLF-1', ['model_card.json']], ['SCLF-2', ['model_card.json', 'golden metrics']], ['../../evil', ['model_card.json']]]);
    for (const [rel] of readCard.mock.calls) { expect(rel).not.toContain('etc/passwd'); expect(rel).not.toContain('evil'); }
  });

  it('the default reader is confined to the models dir (traversal, symlink escape, oversize, malformed all fail soft)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-'));
    const models = path.join(root, 'models'); const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(models, 'probes', 'SPRB-1'), { recursive: true }); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(models, 'probes', 'SPRB-1', 'model_card.json'), '{"trainCount":3}');
    fs.writeFileSync(path.join(outside, 'model_card.json'), '{"trainCount":99}');
    fs.mkdirSync(path.join(models, 'probes', 'SPRB-2')); fs.symlinkSync(path.join(outside, 'model_card.json'), path.join(models, 'probes', 'SPRB-2', 'model_card.json'));
    fs.mkdirSync(path.join(models, 'probes', 'SPRB-3')); fs.writeFileSync(path.join(models, 'probes', 'SPRB-3', 'model_card.json'), '{nope');
    fs.mkdirSync(path.join(models, 'probes', 'SPRB-4')); fs.writeFileSync(path.join(models, 'probes', 'SPRB-4', 'model_card.json'), 'x'.repeat(2 * 1024 * 1024));
    const read = (dir, id) => readModelCardFile(dir, id, { modelsDir: models });
    expect(read(path.join(models, 'probes'), 'SPRB-1')).toEqual({ trainCount: 3 });
    expect(() => read(path.join(models, 'probes'), '../../outside')).toThrow();
    expect(() => read(path.join(models, 'probes'), 'SPRB-2')).toThrow();
    expect(() => read(path.join(models, 'probes'), 'SPRB-3')).toThrow();
    expect(() => read(path.join(models, 'probes'), 'SPRB-4')).toThrow();
    expect(() => read(outside, 'x')).toThrow();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
