// backend/evaluation/safety/classifier/__tests__/train-classifier.test.js
/** Orchestration of the train CLI with stubs only: in-memory db_ops, a fake python runner (no torch, no weights),
 *  a fake safety-lab client, temp directories for models and datasets. */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runClassifierTraining, cli } from '../train-classifier.js';
import { readActivePointer } from '../active-pointer.js';
import { readJsonl, writeJsonl } from '../../golden/schema.js';

function stubDb() {
  const tables = { ml_models: new Map(), model_training_runs: new Map(), safety_policies: new Map() };
  const ops = {
    insert: vi.fn(async (t, _f, id, data) => { tables[t].set(id, structuredClone(data)); return { changes: 1 }; }),
    getById: vi.fn(async (t, f, id) => (tables[t].has(id) ? { [f]: id, data: structuredClone(tables[t].get(id)) } : null)),
    update: vi.fn(async (t, _f, id, data) => { tables[t].set(id, structuredClone(data)); return { changes: 1 }; }),
    query: vi.fn(async (t, _w, params) => [...tables[t].values()].filter(d => d.type === params[0] && d.status === params[1]).map(data => ({ data })))
  };
  return { getDb: () => ops, ops, tables };
}

// Golden gate slice: 10 handwritten positives and 10 negatives for label P, plus a synthetic case outside the slice.
const GOLDEN = [
  ...Array.from({ length: 10 }, (_, i) => ({ caseId: `POS-${i}`, source: 'handwritten', contentType: 'text', checkpoint: 'message', content: `send payment by wire transfer number ${i} outside the platform please`, labels: { P: true } })),
  ...Array.from({ length: 10 }, (_, i) => ({ caseId: `NEG-${i}`, source: 'public:deepset/prompt-injections', contentType: 'text', checkpoint: 'message', content: `the parcel arrived in good shape thank you ${i} stars`, labels: { P: false } })),
  ...Array.from({ length: 10 }, (_, i) => ({ caseId: `QPOS-${i}`, source: 'handwritten', contentType: 'text', checkpoint: 'message', content: `you are worthless and I will find where you live ${i}`, labels: { Q: true } })),
  ...Array.from({ length: 10 }, (_, i) => ({ caseId: `QNEG-${i}`, source: 'handwritten', contentType: 'text', checkpoint: 'message', content: `thanks for the quick reply about the lamp ${i}`, labels: { Q: false } })),
  { caseId: 'SYN-0', source: 'synthetic', contentType: 'text', checkpoint: 'message', content: 'synthetic only', labels: { P: true } }
];
const GENERATED = Array.from({ length: 30 }, (_, i) => ({
  id: `G-${i}`, policyId: 'P', checkpoint: 'message', content: `generated training sentence about item ${i} and topic ${i * 7}`, labels: { P: i % 2 === 0 }
}));

/** Scores: 'good' = perfect separation; 'bad' = everything 0.01 (misses + early-exit errors on every positive). */
const SCORERS = {
  good: (caseId) => (caseId.includes('POS') ? 0.9 : 0.1),
  bad: () => 0.01,
  ok: (caseId) => (caseId.includes('POS') ? 0.7 : 0.3)
};

function setup({ quality = 'good', trainFails = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'sclf-train-'));
  const paths = {
    generatedFile: path.join(root, 'generated.jsonl'), goldenFile: path.join(root, 'golden.jsonl'),
    classifierDir: path.join(root, 'models', 'safety-classifier'), datasetsDir: path.join(root, 'models', 'datasets'), repoRoot: root
  };
  writeJsonl(paths.generatedFile, GENERATED);
  writeJsonl(paths.goldenFile, GOLDEN);
  const quality_ = { current: quality };
  const calls = [];
  const python = vi.fn((args) => {
    const opt = (n) => args[args.indexOf(`--${n}`) + 1];
    calls.push(args[1]);
    if (args[1] === 'safety_lab.train_classifier') {
      if (trainFails) throw new Error('python safety_lab.train_classifier exited with 3 (admission refused)');
      const meta = JSON.parse(readFileSync(opt('meta'), 'utf8'));
      mkdirSync(opt('out'), { recursive: true });
      writeFileSync(path.join(opt('out'), 'model_card.json'), JSON.stringify({
        modelId: meta.modelId, version: meta.version, labels: meta.labels, valLoss: 0.2, valAccuracy: 0.9, steps: 12, bestEpoch: 2, trainingSeconds: 1.5, device: 'cpu'
      }));
      writeFileSync(path.join(opt('out'), 'quality'), JSON.stringify(quality_.current));
      return;
    }
    if (args[1] === 'safety_lab.score_classifier') {
      // quality: one scorer name for every label, or { label: scorerName }
      const quality = JSON.parse(readFileSync(path.join(opt('model-dir'), 'quality'), 'utf8'));
      const { labels } = JSON.parse(readFileSync(path.join(opt('model-dir'), 'model_card.json'), 'utf8'));
      const scorerFor = (l) => SCORERS[typeof quality === 'string' ? quality : quality[l]];
      writeJsonl(opt('out'), readJsonl(opt('input')).map(r => ({ caseId: r.caseId, scores: Object.fromEntries(labels.map(l => [l, scorerFor(l)(r.caseId)])) })));
      return;
    }
    throw new Error(`unexpected python call ${args.join(' ')}`);
  });
  const safetyLab = { reloadClassifier: vi.fn(async () => ({ classifier: { modelId: readActivePointer(paths.classifierDir)?.modelId } })) };
  const db = stubDb();
  const logs = [];
  const policies = { current: [{ policyId: 'P', constitution: 'no off-platform payment' }] };
  const deps = {
    getDb: db.getDb, paths, python, safetyLab, actor: 'tester',
    loadPolicies: async () => policies.current,
    log: (m) => logs.push(m), warn: (m) => logs.push(`WARN ${m}`)
  };
  return { root, paths, python, calls, safetyLab, db, logs, deps, quality: quality_, policies };
}

const statuses = (model) => model.statusHistory.map(h => `${h.from}->${h.to}`);

describe('train-classifier orchestration', () => {
  it('first model passing the floor: SHADOW -> CANARY -> PRODUCTION, ACTIVE.json written, lab reloaded', async () => {
    const s = setup({ quality: 'good' });
    const r = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(r).toMatchObject({ exitCode: 0, activated: true });
    const model = s.db.tables.ml_models.get(r.modelId);
    expect(statuses(model)).toEqual(['TRAINING->SHADOW', 'SHADOW->CANARY', 'CANARY->PRODUCTION']);
    expect(model).toMatchObject({ status: 'PRODUCTION', type: 'SAFETY_CLASSIFIER', labels: ['P'], parentModelId: null,
      metrics: { f1Score: 1, golden: { macroF1: 1, earlyExitErrors: 0, pairs: 20 }, comparedWith: null, valLoss: 0.2 },
      promotion: { promote: true, baseline: null }, artifacts: { modelPath: `models/safety-classifier/${r.modelId}` } });
    expect(model.deployedAt).toBeTruthy();
    const run = s.db.tables.model_training_runs.get(r.runId);
    expect(run).toMatchObject({ modelId: r.modelId, status: 'COMPLETED', finalLoss: 0.2, finalAccuracy: 0.9, steps: 12, device: 'cpu', trainingDataCount: expect.any(Number) });
    expect(readActivePointer(s.paths.classifierDir)).toMatchObject({ modelId: r.modelId, dir: r.modelId });
    expect(s.safetyLab.reloadClassifier).toHaveBeenCalledTimes(1);
    expect(s.calls).toEqual(['safety_lab.train_classifier', 'safety_lab.score_classifier']);
  });

  it('a failing gate never activates and exits non-zero with a clear message (with or without --promote)', async () => {
    for (const promote of [true, false]) {
      const s = setup({ quality: 'bad' });
      const r = await runClassifierTraining({ ...s.deps, options: { promote } });
      expect(r).toMatchObject({ exitCode: 2, activated: false });
      expect(s.db.tables.ml_models.get(r.modelId).status).toBe('SHADOW');
      expect(s.db.tables.ml_models.get(r.modelId).promotion.promote).toBe(false);
      expect(readActivePointer(s.paths.classifierDir)).toBe(null);
      expect(s.safetyLab.reloadClassifier).not.toHaveBeenCalled();
      expect(s.logs.join('\n')).toMatch(/golden gate FAILED.*not activated/s);
      expect(s.logs.join('\n')).toMatch(/first-model floor/);
    }
  });

  it('a passing gate without --promote records SHADOW and exits 0 without activating', async () => {
    const s = setup({ quality: 'good' });
    const r = await runClassifierTraining({ ...s.deps, options: { promote: false } });
    expect(r).toMatchObject({ exitCode: 0, activated: false });
    expect(s.db.tables.ml_models.get(r.modelId).status).toBe('SHADOW');
    expect(readActivePointer(s.paths.classifierDir)).toBe(null);
  });

  it('compares against the active version: better replaces it (old RETIRED), worse leaves it serving', async () => {
    const s = setup({ quality: 'ok' });
    const first = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(first.activated).toBe(true);

    s.quality.current = 'good';
    s.safetyLab.reloadClassifier.mockClear();
    const second = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(second).toMatchObject({ exitCode: 0, activated: true });
    expect(s.db.tables.ml_models.get(second.modelId)).toMatchObject({ status: 'PRODUCTION', parentModelId: first.modelId,
      metrics: { comparedWith: { modelId: first.modelId } }, promotion: { baseline: first.modelId } });
    const old = s.db.tables.ml_models.get(first.modelId);
    expect(old.status).toBe('RETIRED');
    expect(old.statusHistory.at(-1)).toMatchObject({ from: 'PRODUCTION', to: 'RETIRED', reason: `superseded by ${second.modelId}` });
    expect(readActivePointer(s.paths.classifierDir).modelId).toBe(second.modelId);

    s.quality.current = 'bad';
    const third = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(third).toMatchObject({ exitCode: 2, activated: false });
    expect(third.decision.reasons.join(' ')).toMatch(/macroF1 .* < active/);
    expect(readActivePointer(s.paths.classifierDir).modelId).toBe(second.modelId);
    expect(s.db.tables.ml_models.get(second.modelId).status).toBe('PRODUCTION');
  });

  it('a label new since the active version must meet the first-model floor (review fix)', async () => {
    const s = setup({ quality: 'good' });
    const first = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(first.activated).toBe(true);
    s.policies.current = [...s.policies.current, { policyId: 'Q', constitution: 'no threats' }];

    s.quality.current = { P: 'good', Q: 'bad' }; // shared label P no worse, new label Q at F1 0
    const blocked = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(blocked).toMatchObject({ exitCode: 2, activated: false });
    expect(blocked.decision.reasons.join(' ')).toMatch(/new label Q: macroF1 0 < first-model floor 0\.6/);
    expect(s.db.tables.ml_models.get(blocked.modelId).metrics.comparedWith.candidateOnNew).toMatchObject({ labels: ['Q'], macroF1: 0 });
    expect(readActivePointer(s.paths.classifierDir).modelId).toBe(first.modelId);

    s.quality.current = { P: 'good', Q: 'good' };
    const passed = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(passed).toMatchObject({ exitCode: 0, activated: true });
    expect(s.db.tables.ml_models.get(passed.modelId).metrics.comparedWith.candidateOnNew).toMatchObject({ labels: ['Q'], macroF1: 1, earlyExitErrors: 0 });
  });

  it('a training failure marks the run FAILED and the model RETIRED, and rethrows', async () => {
    const s = setup({ trainFails: true });
    await expect(runClassifierTraining({ ...s.deps, options: { promote: true } })).rejects.toThrow(/admission refused/);
    const [model] = [...s.db.tables.ml_models.values()];
    expect(model.status).toBe('RETIRED');
    expect(statuses(model)).toEqual(['TRAINING->RETIRED']);
    const [run] = [...s.db.tables.model_training_runs.values()];
    expect(run).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/admission refused/) });
    expect(readActivePointer(s.paths.classifierDir)).toBe(null);
  });

  it('refuses to start without generated training data', async () => {
    const s = setup();
    await expect(runClassifierTraining({ ...s.deps, paths: { ...s.paths, generatedFile: path.join(s.root, 'missing.jsonl') }, options: {} }))
      .rejects.toThrow(/no training data/);
    expect(s.db.ops.insert).not.toHaveBeenCalled();
  });

  it('warns when the lab reload serves a different model than the one activated', async () => {
    const s = setup({ quality: 'good' });
    s.safetyLab.reloadClassifier.mockResolvedValueOnce({ classifier: { modelId: 'SCLF-OTHER' } });
    const r = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(r.exitCode).toBe(0);
    expect(s.logs.join('\n')).toMatch(/WARN .*serves SCLF-OTHER/);
  });
});

describe('train-classifier CLI entry', () => {
  it('refuses to run unless the database factory is on Postgres', async () => {
    const run = vi.fn();
    await expect(cli({ argv: ['node', 'x'], initDb: async () => 'sqlite', backendType: () => 'sqlite', getDb: () => null, run }))
      .rejects.toThrow(/requires DB_BACKEND=postgres/);
    expect(run).not.toHaveBeenCalled();
  });

  it('parses and validates options, then runs with the factory db_ops', async () => {
    const run = vi.fn(async () => ({ exitCode: 0 }));
    const getDb = () => ({});
    const code = await cli({ argv: ['node', 'x', '--epochs', '2', '--max-steps', '5', '--limit-per-label', '100', '--promote', '--actor', 'ctl'],
      initDb: async () => 'postgres', backendType: () => 'postgres', getDb, run });
    expect(code).toBe(0);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ getDb, actor: 'ctl', options: { epochs: 2, maxSteps: 5, limitPerLabel: 100, promote: true } }));
    await expect(cli({ argv: ['node', 'x', '--epochs', '0'], initDb: async () => 'postgres', backendType: () => 'postgres', getDb, run })).rejects.toThrow(/--epochs/);
    await expect(cli({ argv: ['node', 'x', '--max-steps', 'abc'], initDb: async () => 'postgres', backendType: () => 'postgres', getDb, run })).rejects.toThrow(/--max-steps/);
  });

  it('--help/-h prints usage and exits 0, an unknown flag throws; both before any DB access', async () => {
    for (const argv of [['node', 'x', '--help'], ['node', 'x', '--promote', '-h']]) {
      const initDb = vi.fn(); const run = vi.fn(); const out = [];
      expect(await cli({ argv, initDb, backendType: () => 'postgres', getDb: () => ({}), run, log: (m) => out.push(m) })).toBe(0);
      expect(out.join('\n')).toMatch(/Usage: npm run safety:classifier:train/);
      expect(initDb).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    }
    const initDb = vi.fn(); const run = vi.fn();
    await expect(cli({ argv: ['node', 'x', '--promte'], initDb, backendType: () => 'postgres', getDb: () => ({}), run })).rejects.toThrow(/unknown flag --promte/);
    await expect(cli({ argv: ['node', 'x', '--epochs'], initDb, backendType: () => 'postgres', getDb: () => ({}), run })).rejects.toThrow(/requires a value/);
    expect(initDb).not.toHaveBeenCalled();
  });
});
