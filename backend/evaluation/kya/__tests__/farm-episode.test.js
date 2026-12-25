// plan K3 Task 7: one small seed, played for real, as the evaluation sees it. No server, no model server, no LLM.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { BEHAVIOUR_FEATURE_IDS, toVector } from '../../../agents/core/agent-identity/behaviour-features.js';
import { scoreFromProbability } from '../../../services/kya/model/model-scorer.js';

// no plan of a reserved seed is made in this file, whatever the code under test does
vi.mock('../../../services/kya/simulator/plan-k2.js', async (original) => { const real = await original(); return { ...real, planK2Run: (o) => { if (!(o.seed < 1900)) throw new Error('planned'); return real.planK2Run(o); } }; });
const llm = vi.hoisted(() => ({ calls: 0 }));
vi.stubGlobal('fetch', new Proxy(globalThis.fetch, { apply(target, self, args) { const url = String(args[0]?.url ?? args[0]); if (!url.startsWith('http://127.0.0.1:')) { llm.calls++; throw new Error('a paid or remote call'); } return Reflect.apply(target, self, args); } }));
const { farmFollower, playSeed } = await import('../farm-episode.js');
const { farmMetrics } = await import('../farm-metrics.js');
const { openStagedModel, scoreVectors } = await import('../kya-onnx.js');
const { extraPoints, rescored } = await import('../farm-calibration.js');
const { rulesInUse } = await import('../farm-seal.js');
const { replayKyaPlan } = await import('../replay.js');
const SEED = 1801;

describe('one seed', () => {
  let e;
  beforeAll(async () => { e = await playSeed({ seed: SEED, purpose: 'smoke', replays: ['k2', 'no_farms', 'farms'] }); }, 120000);

  it('has the same checkouts under every replay, with what the rules, the issuer and the plan say of them', () => {
    const { k2, no_farms: noFarms, farms } = e.runs;
    const facts = (run) => run.checkouts.map(({ step, kind, groupId, y, cents, approved, observed, base }) => ({ step, kind, groupId, y, cents, approved, observed, base }));
    expect(facts(noFarms)).toEqual(facts(farms));
    expect(facts(k2)).toEqual(facts(farms));
    expect(farms.checkouts.length).toBeGreaterThan(500);
    expect(new Set(farms.checkouts.map(c => c.y))).toEqual(new Set([null, 0, 1]));
    expect(farms.notObserved.foreign_currency).toBe(farms.checkouts.filter(c => !c.observed).length);
    expect(farms.checkouts.filter(c => !c.observed).every(c => c.approved === null)).toBe(true);
  });
  it('the farm job ran at its live interval for two days, and only where it should', () => {
    expect([e.runs.farms.jobTicks, e.runs.no_farms.jobTicks, e.runs.k2.jobTicks]).toEqual([576, 576, 0]);
    expect(e.runs.farms.farms.length).toBeGreaterThan(0);
    expect(e.runs.no_farms.farms).toEqual([]);
    expect(e.runs.farms.checkouts.some(c => c.farm)).toBe(true);
    expect(e.runs.no_farms.checkouts.some(c => c.farm)).toBe(false);
    for (const f of e.runs.farms.farms) {
      expect([...f.namedAt.keys()].sort()).toEqual([...f.members].sort());
      expect(f.firstFoundMs).toBe(Math.min(...f.namedAt.values()));
    }
  });
  it('a checkout is in a farm only after a tick had named its buyer', () => {
    const named = new Map(e.runs.farms.farms.flatMap(f => [...f.namedAt]));
    for (const c of e.runs.farms.checkouts.filter(x => x.farm)) expect(named.get(c.principalKey)).toBeLessThanOrEqual(Date.parse(c.ts));
  });
  it('operators are classed by what they serve, and charged for farms only when the job ran', () => {
    const classes = e.runs.farms.operators.map(o => o.class);
    expect(classes).toEqual(expect.arrayContaining(['benign', 'benign_base', 'sloppy', 'malicious_base']));
    expect(classes.some(c => c.startsWith('malicious_farm'))).toBe(true);
    const charged = (run) => run.operators.reduce((n, o) => n + (o.charges.rep_farm_active ?? 0), 0);
    expect(charged(e.runs.farms)).toBeGreaterThan(0);
    expect(charged(e.runs.no_farms)).toBe(0);
  });
  it('Payments scored with the weights that the calibration calls the ones in use', () => {
    const { weights, farm, behaviour } = rulesInUse();
    expect(e.runs.farms.weightsVersions).toEqual([weights.version]);
    expect([farm.version, behaviour.version]).toEqual(['kya-farm-v2', 'kya-behaviour-v2']);
  });
  it('gives metrics for a configuration without a model, and none of it names a person, an operator or a key', () => {
    for (const config of ['rules', 'rules_farms']) {
      const text = JSON.stringify(farmMetrics([e], { config }));
      expect(text).not.toMatch(/(?:KOP|KAG|KKY|KRQ|CHK|KFM|KVR|KMD|KPR|BYR)-|_[a-p]{20}/);
      expect(text).not.toMatch(/\b1[6-9]\d{11}\b/);   // no time in ms
    }
    expect(llm.calls).toBe(0);
  });
  it('the points of the Payments weights, worked out here, are those that Payments gave', async () => {
    const active = JSON.parse(readFileSync(new URL('../../../agents/core/payment-risk/weights/agent-weights-v1.json', import.meta.url), 'utf8')).behaviour;
    const without = new Map(e.runs.k2.checkouts.map(c => [c.step, c.pay]));
    let raised = 0;
    for (const c of e.runs.farms.checkouts.filter(x => x.pay)) {
      const found = rescored({ ...without.get(c.step), behaviourRisk: c.pay.behaviourRisk, operatorReputation: c.pay.operatorReputation }, active);
      expect(found, c.step).toEqual({ value: c.pay.value, band: c.pay.band });
      raised += extraPoints(c.pay, active) > 0 ? 1 : 0;
    }
    expect(raised).toBeGreaterThan(50);
  });
});

describe('a seed is played only for what it is for (nothing is played here)', () => {
  const replay = vi.fn(async () => { throw new Error('played'); });
  it.each([[3301, undefined], [3301, 'smoke'], [3301, 'calibration'], [3301, 'benchmark'], [3701, 'held_out'], [3101, 'held_out'], [1801, 'held_out'], [4001, 'smoke'], [3501, 'smoke'], [1900, 'smoke'], [1801, undefined], [1801, 'training'], ['1801', 'smoke'], [-1, 'smoke']])('%j for %j', async (seed, purpose) => {
    await expect(playSeed({ seed, purpose, replays: ['farms'], replay })).rejects.toMatchObject({ code: expect.stringMatching(/^(seed_reserved|seeds_invalid|purpose_unknown|seed_purpose_mismatch)$/) });
    expect(replay).not.toHaveBeenCalled();
  });
});

describe('farms from tick to tick', () => {
  const row = (members, over = {}) => ({ status: 'ACTIVE', operatorId: 'A', members, families: ['testing'], ...over });
  it('whoever was named counts, from the first tick that did; a farm that joins two is one; another operator\'s is not', () => {
    const f = farmFollower();
    f.add([row(['a', 'b', 'c']), row(['x', 'y', 'z'])], 10);
    f.add([row(['a', 'b', 'd'], { families: ['scalping'] }), row(['x', 'y', 'z'], { status: 'CLOSED' }), row(['a', 'b', 'c'], { operatorId: 'B' })], 20);
    expect(f.farms.map(k => [k.operatorId, [...k.members].sort().join(''), k.firstFoundMs])).toEqual([['A', 'abcd', 10], ['A', 'xyz', 10], ['B', 'abc', 20]]);
    f.add([row(['d', 'x', 'w'])], 30);
    const [joined] = f.farms;
    expect(f.farms).toHaveLength(2);
    expect([[...joined.members].sort().join(''), joined.namedAt.get('d'), joined.namedAt.get('x'), joined.namedAt.get('w'), [...joined.families].sort()]).toEqual(['abcdwxyz', 20, 10, 30, ['scalping', 'testing']]);
  });
});

describe('what makes a seed incomplete', () => {
  const broken = (change) => async (plan, options) => { const r = await replayKyaPlan(plan, options); change(r); return r; };
  const play = (change) => playSeed({ seed: SEED, purpose: 'smoke', replays: ['k2'], replay: broken(change) });
  it.each([
    ['an event Payments refused', (r) => { r.payProblems.push('event_invalid'); }, 'payments_event_invalid'],
    ['a checkout that was never handed over', (r) => { const id = [...r.handoffs].find(([, h]) => h.status === 'submitted')[0]; r.handoffs.set(id, { status: 'publish_unknown', issuer: null }); }, 'handoff_publish_unknown'],
    ['a verified checkout without a hand-over', (r) => { r.handoffs.delete([...r.handoffs].find(([, h]) => h.status === 'submitted')[0]); }, 'handoff_missing'],
    ['a checkout without a score', (r) => { r.payScores.pop(); }, 'payments_score_missing'],
    ['an issuer that did not answer', (r) => { r.payCheckouts[0].issuer = null; }, 'issuer_answer_missing']
  ])('%s', async (_name, change, reason) => {
    await expect(play(change)).rejects.toMatchObject({ code: 'seed_incomplete', reasons: [reason] });
  }, 60000);
  it('a behaviour row that is partial, or missing', async () => {
    const played = (change) => playSeed({ seed: SEED, purpose: 'smoke', replays: ['no_farms'], replay: broken(change) });
    await expect(played((r) => { r.behaviour[0].status = 'partial'; })).rejects.toMatchObject({ reasons: ['behaviour_incomplete'] });
    await expect(played((r) => { r.behaviour.pop(); })).rejects.toMatchObject({ reasons: ['behaviour_missing'] });
  }, 60000);
});

describe('the ONNX file without a server', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kya-onnx-test-'));
  const python = (code) => spawnSync('python3', ['-c', code, dir], { cwd: fileURLToPath(new URL('../../../ml-training/kya/', import.meta.url)), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  const vectors = Array.from({ length: 40 }, (_, i) => toVector(Object.fromEntries(BEHAVIOUR_FEATURE_IDS.map((id, j) => [id, (i * (j + 1)) % 7]))));
  const url = pathToFileURL(`${dir}/`);
  let expected;
  beforeAll(() => {
    writeFileSync(path.join(dir, 'vectors.json'), JSON.stringify(vectors));
    const r = python(`
import json, os, sys
import numpy as np
from sklearn.linear_model import LogisticRegression
from kya_shared import export_onnx
from kya_train import scores_of
d = sys.argv[1]
X = np.asarray(json.load(open(d + '/vectors.json')), dtype=np.float32)
m = LogisticRegression(max_iter=500).fit(X, (X[:, 0] > 2).astype(int))
b = export_onnx(m, X.shape[1])
os.makedirs(d + '/1')
open(d + '/1/model.onnx', 'wb').write(b)
import kya_train
from kya_shared import onnx_probabilities
print(json.dumps([kya_train.score_of(p) for p in onnx_probabilities(b, X)]))
`);
    expect(r.stderr.split('\n').filter(l => /Error/.test(l))).toEqual([]);
    expected = JSON.parse(r.stdout);
    return () => rmSync(dir, { recursive: true, force: true });
  }, 60000);
  it('gives the trainer\'s scores', () => {
    const probs = scoreVectors(vectors.map((vector, id) => ({ id, vector })), { dir: url });
    expect(vectors.map((_, id) => scoreFromProbability(probs.get(id)))).toEqual(expected);
    expect(new Set(expected).size).toBeGreaterThan(5);
    expect(scoreVectors([], { dir: url }).size).toBe(0);
  });
  it('is refused when it is missing or not the one of its meta', () => {
    const behaviour = JSON.parse(readFileSync(new URL('../../../services/kya/config/kya-behaviour-v2.json', import.meta.url), 'utf8'));
    expect(() => openStagedModel(new URL('file:///nowhere/'))).toThrow(expect.objectContaining({ code: 'model_meta_missing' }));
    const sha256 = createHash('sha256').update(readFileSync(path.join(dir, '1/model.onnx'))).digest('hex');
    const meta = { modelName: 'kya-risk-v1', version: 'kya-risk-v1', sample: false, featuresVersion: behaviour.version, featureIds: [...BEHAVIOUR_FEATURE_IDS], featureConfig: { smallAmountCents: behaviour.smallAmountCents, windowMinutes: behaviour.windowMinutes }, missing: toVector(null)[0],
      input: { name: 'features', datatype: 'FP32', dims: [-1, BEHAVIOUR_FEATURE_IDS.length] }, output: { name: 'probabilities', positiveIndex: 1 }, bands: { greyFrom: 0.5 }, sha256 };
    writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
    expect(openStagedModel(url).sha256).toBe(sha256);
    writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, sha256: 'a'.repeat(64) }));
    expect(() => openStagedModel(url)).toThrow(expect.objectContaining({ code: 'model_sha_mismatch' }));
  });
  it('a model that cannot be run is a failure, never a missing score', () => {
    const bad = mkdtempSync(path.join(tmpdir(), 'kya-onnx-bad-'));
    try { expect(() => scoreVectors([{ id: 1, vector: [1] }], { dir: pathToFileURL(`${bad}/`) })).toThrow(expect.objectContaining({ code: 'onnx_scoring_failed' })); } finally { rmSync(bad, { recursive: true, force: true }); }
  });
});
