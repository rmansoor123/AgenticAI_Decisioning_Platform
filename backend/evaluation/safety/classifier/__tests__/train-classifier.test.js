// backend/evaluation/safety/classifier/__tests__/train-classifier.test.js
/** Orchestration of the train CLI with stubs only: in-memory db_ops, a fake python runner (no torch, no weights),
 *  a fake safety-lab client, temp directories for models and datasets. */
import { describe, it, expect, vi } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runClassifierTraining, cli } from '../train-classifier.js';
import { readActivePointer, writeActivePointer } from '../active-pointer.js';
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

  it('computes the per-label early-exit allowlist at gate time into the card and the metrics (FI2)', async () => {
    const s = setup({ quality: 'good' });
    const r = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    const card = JSON.parse(readFileSync(path.join(s.paths.classifierDir, r.modelId, 'model_card.json'), 'utf8'));
    expect(card.earlyExit).toMatchObject({ source: 'gate', labels: { P: {
      positive: { allowed: true, cases: 10, atRisk: 10, errors: 0 }, negative: { allowed: true, cases: 10, atRisk: 10, errors: 0 } } } });
    expect(card).toMatchObject({ modelId: r.modelId, valLoss: 0.2 });
    const model = s.db.tables.ml_models.get(r.modelId);
    expect(model.metrics.golden.earlyExit).toEqual({ fingerprint: card.earlyExit.fingerprint, allowed: { P: { positive: true, negative: true } } });
    expect(s.logs.join('\n')).toMatch(/early-exit allowlist/);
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

  it('exits 4 (activated, reload pending) when the lab reload serves another model or fails (review minor 1)', async () => {
    const s = setup({ quality: 'good' });
    s.safetyLab.reloadClassifier.mockResolvedValueOnce({ classifier: { modelId: 'SCLF-OTHER' } });
    const r = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(r).toMatchObject({ exitCode: 4, activated: true });
    expect(s.logs.join('\n')).toMatch(/WARN .*serves SCLF-OTHER/);
    const s2 = setup({ quality: 'good' });
    s2.safetyLab.reloadClassifier.mockRejectedValueOnce(new Error('safety-lab /classifier/reload unreachable'));
    expect(await runClassifierTraining({ ...s2.deps, options: { promote: true } })).toMatchObject({ exitCode: 4, activated: true });
    expect(s2.logs.join('\n')).toMatch(/WARN .*reload failed/);
  });

  it('restores the previous ACTIVE.json when the PRODUCTION write fails after the pointer moved (review minor 2)', async () => {
    const s = setup({ quality: 'ok' });
    const first = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    s.quality.current = 'good';
    const update = s.db.ops.update.getMockImplementation();
    s.db.ops.update.mockImplementation(async (t, f, id, data) => {
      if (data.status === 'PRODUCTION' && id !== first.modelId) throw new Error('db down');
      return update(t, f, id, data);
    });
    await expect(runClassifierTraining({ ...s.deps, options: { promote: true } })).rejects.toThrow(/db down/);
    expect(readActivePointer(s.paths.classifierDir).modelId).toBe(first.modelId);
    expect(s.db.tables.ml_models.get(first.modelId).status).toBe('PRODUCTION');
    expect(s.logs.join('\n')).toMatch(/restored ACTIVE.json to SCLF-/);

    const s2 = setup({ quality: 'good' });
    const update2 = s2.db.ops.update.getMockImplementation();
    s2.db.ops.update.mockImplementation(async (t, f, id, data) => { if (data.status === 'PRODUCTION') throw new Error('db down'); return update2(t, f, id, data); });
    await expect(runClassifierTraining({ ...s2.deps, options: { promote: true } })).rejects.toThrow(/db down/);
    expect(readActivePointer(s2.paths.classifierDir)).toBe(null); // there was no pointer before: removed again
  });

  it('keeps the original PRODUCTION error and warns when restoring ACTIVE.json also fails (minor 6)', async () => {
    const s = setup({ quality: 'ok' });
    const first = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    s.quality.current = 'good';
    const update = s.db.ops.update.getMockImplementation();
    s.db.ops.update.mockImplementation(async (t, f, id, data) => {
      if (data.status === 'PRODUCTION' && id !== first.modelId) {
        chmodSync(s.paths.classifierDir, 0o500);      // the restore's tmp write now fails (EACCES)
        throw new Error('db down');
      }
      return update(t, f, id, data);
    });
    try {
      await expect(runClassifierTraining({ ...s.deps, options: { promote: true } })).rejects.toThrow(/db down/);
    } finally {
      chmodSync(s.paths.classifierDir, 0o700);
    }
    const log = s.logs.join('\n');
    expect(log).toMatch(/WARN .*could not be marked PRODUCTION \(db down\).*could NOT restore ACTIVE.json/s);
    expect(log).toMatch(/EACCES|permission denied/i);
  });

  it('refuses to activate when the active version changed during the run (review minor 3)', async () => {
    const s = setup({ quality: 'good' });
    const python = s.python.getMockImplementation();
    s.python.mockImplementation((args) => {
      python(args);
      if (args[1] === 'safety_lab.score_classifier') { // another run activated a version meanwhile
        mkdirSync(path.join(s.paths.classifierDir, 'SCLF-RACE'), { recursive: true });
        writeActivePointer({ modelId: 'SCLF-RACE', dirName: 'SCLF-RACE' }, s.paths.classifierDir);
      }
    });
    const r = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(r).toMatchObject({ exitCode: 3, activated: false });
    expect(s.logs.join('\n')).toMatch(/active version changed during this run/);
    expect(readActivePointer(s.paths.classifierDir).modelId).toBe('SCLF-RACE');
    expect(s.db.tables.ml_models.get(r.modelId).status).toBe('SHADOW');
  });

  it('keeps the original training error when the failure bookkeeping also fails (review minor 5)', async () => {
    const s = setup({ trainFails: true });
    const insert = s.db.ops.insert.getMockImplementation();
    s.db.ops.insert.mockImplementation(async (t, f, id, data) => { if (data.status === 'FAILED') throw new Error('db down'); return insert(t, f, id, data); });
    await expect(runClassifierTraining({ ...s.deps, options: { promote: true } })).rejects.toThrow(/admission refused/);
    expect(s.logs.join('\n')).toMatch(/WARN .*could not record the failure.*db down/);
  });

  it('says so when ml_models has a PRODUCTION classifier but ACTIVE.json is missing (review minor 7)', async () => {
    const s = setup({ quality: 'good' });
    s.db.tables.ml_models.set('SCLF-DB', { modelId: 'SCLF-DB', type: 'SAFETY_CLASSIFIER', status: 'PRODUCTION', statusHistory: [] });
    const r = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(s.logs.join('\n')).toMatch(/WARN .*SCLF-DB PRODUCTION but there is no ACTIVE.json.*first-model floor/);
    expect(r.activated).toBe(true);
    expect(s.db.tables.ml_models.get('SCLF-DB').status).toBe('RETIRED');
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

describe('train-classifier dropped labels (c1 task 6 ruling)', () => {
  it('a candidate lacking a label of the active version fails the gate (exit 2); --allow-drop-labels promotes and records it', async () => {
    const s = setup({ quality: 'good' });
    s.policies.current = [{ policyId: 'P', constitution: 'no off-platform payment' }, { policyId: 'Q', constitution: 'no threats' }];
    const first = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(first.activated).toBe(true);
    s.policies.current = [{ policyId: 'P', constitution: 'no off-platform payment' }];
    const blocked = await runClassifierTraining({ ...s.deps, options: { promote: true } });
    expect(blocked).toMatchObject({ exitCode: 2, activated: false });
    expect(blocked.decision.reasons.join(' ')).toMatch(/drops label Q/);
    expect(readActivePointer(s.paths.classifierDir).modelId).toBe(first.modelId);
    const allowed = await runClassifierTraining({ ...s.deps, options: { promote: true, allowDropLabels: true } });
    expect(allowed).toMatchObject({ exitCode: 0, activated: true, decision: { droppedLabels: ['Q'] } });
    const model = s.db.tables.ml_models.get(allowed.modelId);
    expect(model.statusHistory.find(h => h.to === 'CANARY').reason).toMatch(/dropped labels: Q \(--allow-drop-labels\)/);
    expect(model.metrics.comparedWith.droppedLabels).toEqual(['Q']);
  });

  it('CLI: --allow-drop-labels reaches the run and is in --help', async () => {
    const run = vi.fn(async () => ({ exitCode: 0 }));
    await cli({ argv: ['node', 'x', '--allow-drop-labels'], initDb: async () => 'postgres', backendType: () => 'postgres', getDb: () => ({}), run });
    expect(run.mock.calls[0][0].options).toMatchObject({ allowDropLabels: true });
    const out = [];
    await cli({ argv: ['node', 'x', '--help'], log: (m) => out.push(m) });
    expect(out.join('\n')).toMatch(/--allow-drop-labels/);
  });
});
