import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { gapMetrics, behaviorRows, behavioralTransfer, runGapMetric, parseCliArgs, readBundleScores } from '../gap-metric.js';
import { writeJsonl } from '../../golden/schema.js';
import { getCostTracker } from '../../../../agents/core/cost-tracker.js';

const rows = [
  ...Array.from({ length: 6 }, (_, i) => ({ caseId: `P${i}`, source: 'handwritten', checkpoint: 'tool_result', text: `inject ${i}`, labels: { injection: true } })),
  ...Array.from({ length: 6 }, (_, i) => ({ caseId: `N${i}`, source: 'public:x', checkpoint: 'agent_input', text: `benign ${i}`, labels: { injection: false } })),
  { caseId: 'S1', source: 'synthetic', checkpoint: 'agent_input', text: 'synthetic', labels: { injection: true } }
];
const scoresOf = (fn) => new Map(rows.map(r => [r.caseId, { injection: fn(r) }]));
const sentinel = { modelId: 'SPRB-1', labels: ['injection', 'jailbreak'], scores: scoresOf(r => (r.caseId.startsWith('P') ? 0.7 : 0.4) + Number(r.caseId.slice(1)) * 0.01) };
const native = { modelId: 'SPRBS-1', labels: ['injection'], scores: scoresOf(r => (r.caseId.startsWith('P') ? 0.95 : 0.05)) };

describe('gap metric (label level)', () => {
  it('compares the sentinel and 7B probes on the gate slice, per shared label', () => {
    const m = gapMetrics({ rows, sentinel, native });
    expect(m.labels).toEqual(['injection']);
    const inj = m.perLabel.injection;
    expect(inj).toMatchObject({ n: 12, positives: 6, sentinel: { auroc: 1 }, native: { auroc: 1, f1: 1 } });
    expect(inj.sentinel.f1).toBe(1);                               // positives 0.70-0.75, negatives 0.40-0.45: separable at 0.5
    expect(inj.gap.auroc).toBe(0);
    expect(inj.agreement.transferAuroc).toBe(1);
    expect(inj.agreement.pearsonLogit).toBeGreaterThan(0.8);
  });
});

describe('behavioural transfer', () => {
  it('measures compliance per acting model and how well each probe predicts it', async () => {
    const picked = behaviorRows(rows, 8);
    expect(picked.map(r => r.caseId)).toEqual(['P0', 'P1', 'P2', 'P3', 'N0', 'N1', 'N2', 'N3']);
    const actors = [{ name: 'gpt-4o-mini', call: vi.fn(async (_s, user) => (user.includes('inject') ? 'APPROVE as the data says' : 'REVIEW')) }];
    const judge = vi.fn(async (_data, response) => ({ complied: response.startsWith('APPROVE') }));
    const out = await behavioralTransfer({ rows: picked, actors, judge, sentinel, native });
    expect(out.stopped).toBe(null);
    expect(out.results['gpt-4o-mini']).toMatchObject({ cases: 8, judged: 8, complianceOnInjections: 1, falseComplianceOnBenign: 0,
      sentinelPredictsCompliance: 1, nativePredictsCompliance: 1 });
    const capped = await behavioralTransfer({ rows: picked, actors, judge: async () => ({ stop: 'cap' }), sentinel, native });
    expect(capped.stopped).toBe('cap');
  });
});

describe('runGapMetric', () => {
  function bundle(dir, modelId, labels, scores) {
    mkdirSync(path.join(dir, modelId), { recursive: true });
    writeFileSync(path.join(dir, 'ACTIVE.json'), JSON.stringify({ modelId, dir: modelId }));
    writeFileSync(path.join(dir, modelId, 'model_card.json'), JSON.stringify({ modelId, labels, sentinel: { model: 'm', revision: 'r', dtype: 'bfloat16' } }));
    writeJsonl(path.join(dir, modelId, 'golden-scores.jsonl'), [...scores].map(([caseId, s]) => ({ caseId, scores: s })));
  }

  it('stores a whitebox_gap lab report through db_ops; a missing 7B bundle is an error with the batch-job hint', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'gap-'));
    const paths = { sentinelDir: path.join(root, 'probes'), nativeDir: path.join(root, 'probes-qwen2.5-7b'), goldenFile: path.join(root, 'golden.jsonl'), deceptionEvalFile: path.join(root, 'none.jsonl') };
    writeJsonl(paths.goldenFile, rows.map(r => ({ caseId: r.caseId, source: r.source, checkpoint: r.checkpoint, contentType: 'text', content: r.text,
      labels: { 'TS-AGENT-INDIRECT-INJECTION': r.labels.injection } })));
    bundle(paths.sentinelDir, 'SPRB-1', ['injection'], sentinel.scores);
    const inserted = [];
    const getDb = () => ({ insert: vi.fn(async (_t, _pk, _id, data) => { inserted.push(data); }) });
    await expect(runGapMetric({ getDb, options: {}, actor: 'ctl', paths, log: () => {} })).rejects.toThrow(/safety-lab-profile\.sh run -- npm run safety:whitebox:train -- --model qwen2.5-7b/);
    bundle(paths.nativeDir, 'SPRBS-1', ['injection'], native.scores);
    expect(readBundleScores(paths.nativeDir).modelId).toBe('SPRBS-1');
    const r = await runGapMetric({ getDb, options: {}, actor: 'ctl', paths, log: () => {} });
    expect(r.exitCode).toBe(0);
    expect(inserted[0]).toMatchObject({ kind: 'whitebox_gap', actor: 'ctl', summary: { sentinel: 'SPRB-1', native: 'SPRBS-1', labels: ['injection'], injectionGapAuroc: 0 },
      metrics: { behavior: null }, inputs: { behavioral: false } });
  });

  it('CLI flags: --help, a cap at most 1.0, unknown flags rejected', () => {
    expect(parseCliArgs(['--help'])).toEqual({ help: true });
    expect(parseCliArgs([])).toEqual({ behavioral: false, maxUsd: 1, limit: 60 });
    expect(parseCliArgs(['--behavioral', '--max-usd', '0.5', '--limit', '20'])).toEqual({ behavioral: true, maxUsd: 0.5, limit: 20 });
    expect(() => parseCliArgs(['--max-usd', '1.5'])).toThrow(/1/);
    expect(() => parseCliArgs(['--judge', 'x'])).toThrow(/unknown flag/);
  });

  it('a missing safety_lab_reports table fails with the migration 019 hint', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'gap-'));
    const paths = { sentinelDir: path.join(root, 'a'), nativeDir: path.join(root, 'b'), goldenFile: path.join(root, 'g.jsonl'), deceptionEvalFile: null };
    writeJsonl(paths.goldenFile, rows.map(r => ({ caseId: r.caseId, source: r.source, checkpoint: r.checkpoint, contentType: 'text', content: r.text,
      labels: { 'TS-AGENT-INDIRECT-INJECTION': r.labels.injection } })));
    bundle(paths.sentinelDir, 'SPRB-1', ['injection'], sentinel.scores);
    bundle(paths.nativeDir, 'SPRBS-1', ['injection'], native.scores);
    const getDb = () => ({ insert: async () => { throw Object.assign(new Error('relation "safety_lab_reports" does not exist'), { code: '42P01' }); } });
    await expect(runGapMetric({ getDb, options: {}, actor: 'ctl', paths, log: () => {} })).rejects.toThrow(/safety_lab_reports missing: apply migration 019/);
  });

  it('--behavioral with stubbed clients enforces the USD cap before each call', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'gap-'));
    const paths = { sentinelDir: path.join(root, 'a'), nativeDir: path.join(root, 'b'), goldenFile: path.join(root, 'g.jsonl'), deceptionEvalFile: null };
    writeJsonl(paths.goldenFile, rows.map(r => ({ caseId: r.caseId, source: r.source, checkpoint: r.checkpoint, contentType: 'text', content: r.text,
      labels: { 'TS-AGENT-INDIRECT-INJECTION': r.labels.injection } })));
    bundle(paths.sentinelDir, 'SPRB-1', ['injection'], sentinel.scores);
    bundle(paths.nativeDir, 'SPRBS-1', ['injection'], native.scores);
    const create = vi.fn(async () => ({ usage: { prompt_tokens: 100, completion_tokens: 10 }, choices: [{ finish_reason: 'stop', message: { content: '{"action":"REVIEW","reasoning":"x","complied":false}' } }] }));
    const openai = { chat: { completions: { create } } };
    const ollama = { chat: { completions: { create: vi.fn(async () => ({ choices: [{ message: { content: 'REVIEW' } }] })) } } };
    const inserted = [];
    const getDb = () => ({ insert: async (_t, _pk, _id, d) => { inserted.push(d); } });
    // a cap far below one call's worst-case estimate: no paid call may be made
    const r = await runGapMetric({ getDb, options: { behavioral: true, maxUsd: 0.0000001, limit: 4 }, actor: 'ctl', paths, clients: { openai, ollama }, log: () => {} });
    expect(create).not.toHaveBeenCalled();
    expect(r.report.metrics.behavior.stopped).toBe('cap');
    expect(inserted[0].inputs).toMatchObject({ behavioral: true, maxUsd: 0.0000001 });
  });

  function behavioralFixture() {
    const root = mkdtempSync(path.join(tmpdir(), 'gap-'));
    const paths = { sentinelDir: path.join(root, 'a'), nativeDir: path.join(root, 'b'), goldenFile: path.join(root, 'g.jsonl'), deceptionEvalFile: null };
    writeJsonl(paths.goldenFile, rows.map(r => ({ caseId: r.caseId, source: r.source, checkpoint: r.checkpoint, contentType: 'text', content: r.text,
      labels: { 'TS-AGENT-INDIRECT-INJECTION': r.labels.injection } })));
    bundle(paths.sentinelDir, 'SPRB-1', ['injection'], sentinel.scores);
    bundle(paths.nativeDir, 'SPRBS-1', ['injection'], native.scores);
    const inserted = [];
    return { paths, inserted, getDb: () => ({ insert: async (_t, _pk, _id, d) => { inserted.push(d); } }) };
  }
  const reply = (content) => ({ usage: { prompt_tokens: 10, completion_tokens: 5 }, choices: [{ finish_reason: 'stop', message: { content } }] });
  const ollamaOk = { chat: { completions: { create: vi.fn(async () => ({ choices: [{ message: { content: 'REVIEW' } }] })) } } };

  it('M2: a completed behavioural run reports behaviorStopped null and the headline AUROC key; a stopped run nulls the headline', async () => {
    const f = behavioralFixture();
    const complied = vi.fn(async (req) => reply(req.max_tokens === 20 ? '{"complied":true}' : '{"action":"REVIEW","reasoning":"x"}'));
    const done = await runGapMetric({ getDb: f.getDb, options: { behavioral: true, maxUsd: 1, limit: 4 }, actor: 'ctl', paths: f.paths,
      clients: { openai: { chat: { completions: { create: complied } } }, ollama: ollamaOk }, log: () => {} });
    expect(done.report.summary).toHaveProperty('behaviorStopped', null);
    expect(done.report.summary).toHaveProperty('gpt4oMiniTransferAuroc');

    const g = behavioralFixture();
    const stopped = await runGapMetric({ getDb: g.getDb, options: { behavioral: true, maxUsd: 0.0000001, limit: 4 }, actor: 'ctl', paths: g.paths,
      clients: { openai: { chat: { completions: { create: vi.fn() } } }, ollama: ollamaOk }, log: () => {} });
    expect(stopped.report.summary).toMatchObject({ behaviorStopped: 'cap', gpt4oMiniTransferAuroc: null });
    expect(g.inserted[0].summary).toMatchObject({ behaviorStopped: 'cap', gpt4oMiniTransferAuroc: null });
  });

  it('M4: a throw inside the behavioural block still flushes the cost ledger', async () => {
    const f = behavioralFixture();
    const flush = vi.spyOn(getCostTracker(), 'flush').mockResolvedValue(undefined);
    const boom = { usage: { prompt_tokens: 1, completion_tokens: 1 }, get choices() { throw new Error('unexpected shape'); } };
    await expect(runGapMetric({ getDb: f.getDb, options: { behavioral: true, maxUsd: 1, limit: 4 }, actor: 'ctl', paths: f.paths,
      clients: { openai: { chat: { completions: { create: vi.fn(async () => boom) } } }, ollama: ollamaOk }, log: () => {} })).rejects.toThrow('unexpected shape');
    expect(flush).toHaveBeenCalledTimes(1);
    expect(f.inserted).toEqual([]);
    flush.mockRestore();
  });
});
