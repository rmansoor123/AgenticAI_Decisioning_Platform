// plan K3 Task 6: kya-risk-v1 as the observer asks it. Whatever fails is `unavailable` with a code; the served file is the one its
// meta describes; without a model there is a status and nothing else.
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { MODEL_NAME, SERVED_DIR, loadModelMeta, validateModelMeta, verifyModelFile } from '../model-meta.js';
import { ABANDONED_MAX, ABANDON_COOLDOWN_MS, MODEL_TIMEOUT, REQUEST_LIMIT_MS, createKyaModelScorer, modelBandFor, openKyaModel, scoreFromProbability } from '../model-scorer.js';
import { kyaModelCards } from '../card.js';
import { MODEL_STATUS_KEYS, whitelist } from '../../status-view.js';
import { publicCode } from '../../public-codes.js';
import { CONFIG, ENV, answers, metaOf, vector } from './model-helpers.js';

const scorerOf = (fetchImpl, env = {}, meta = metaOf()) => createKyaModelScorer({ env: { ...ENV, ...env }, meta, fetchImpl });
const never = () => new Promise(() => {});
/** A fetch that ends only when it is aborted. */
const hanging = (_url, { signal }) => new Promise((_ok, fail) => { signal.addEventListener('abort', () => fail(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });

describe('an answer', () => {
  it('has a score of four decimals, a band and the version; the request names the tensor of the meta', async () => {
    const fetchImpl = vi.fn(answers(0.73216));
    expect(await scorerOf(fetchImpl).score(vector())).toEqual({ status: 'ok', score: 0.7322, band: 'grey', version: 'kya-risk-v1' });
    expect(fetchImpl.mock.calls[0][0]).toBe('http://localhost:8010/v2/models/kya-risk-v1/infer');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ inputs: [{ name: 'features', shape: [1, 15], datatype: 'FP32', data: vector() }], outputs: [{ name: 'probabilities' }] });
  });
  it('is grey from greyFrom on, exactly', async () => {
    expect([0.6999, 0.7, 0.7001].map(s => modelBandFor(s, { greyFrom: 0.7 }))).toEqual(['low', 'grey', 'grey']);
    expect(modelBandFor(1, { greyFrom: 1.0001 })).toBe('low');
    expect((await scorerOf(answers(0.2)).score(vector())).band).toBe('low');
  });
  it('rounds the served FP32 value as the trainer does', () => {
    expect([0, 1, 0.00005, 0.12345, 0.99996].map(scoreFromProbability)).toEqual([0, 1, 0, 0.1235, 1]);   // 0.00005 is a little less as FP32; the same list is in test_kya_train.py
  });
});

describe('no answer', () => {
  it.each([
    ['a timeout', hanging, 'timeout'],
    ['a server that ignores the abort', never, 'timeout'],
    ['a refused connection', async () => { throw new Error('ECONNREFUSED'); }, 'network'],
    ['a fetch that throws at once', () => { throw new Error('x'); }, 'network'],
    ['HTTP 500', async () => ({ ok: false, status: 500, body: null }), 'http_500'],
    ['no JSON', async () => ({ ok: true, status: 200, json: async () => { throw new Error('x'); } }), 'bad_output'],
    ['another shape', async () => ({ ok: true, status: 200, json: async () => ({ outputs: [{ name: 'probabilities', data: [0.4] }] }) }), 'bad_output'],
    ['another tensor', async () => ({ ok: true, status: 200, json: async () => ({ outputs: [{ name: 'label', data: [0, 1] }] }) }), 'bad_output'],
    ['NaN', answers(NaN), 'bad_output'], ['null', answers(null), 'bad_output'], ['a probability above 1', answers(1.5), 'bad_output']
  ])('%s: unavailable', async (_name, fetchImpl, reason) => {
    const s = scorerOf(fetchImpl, { KYA_MODEL_TIMEOUT_MS: '10' });
    expect(await s.score(vector())).toEqual({ status: 'unavailable', reason });
    expect(s.status()).toMatchObject({ scored: 0, unavailable: 1, codes: { [reason]: 1 }, lastFailureCode: reason });
  });
  it('a vector of another length or with a hole is not sent', async () => {
    const fetchImpl = vi.fn(answers(0.5)); const s = scorerOf(fetchImpl);
    for (const v of [[], vector().slice(1), [...vector(), 1], vector().with(3, NaN), vector().with(3, null), null]) expect(await s.score(v)).toEqual({ status: 'unavailable', reason: 'bad_input' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('five failures open the breaker: no request, no waiting', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('x'); }); const s = scorerOf(fetchImpl);
    for (let i = 0; i < 5; i++) await s.score(vector());
    expect(await s.score(vector())).toEqual({ status: 'unavailable', reason: 'breaker_open' });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(s.status()).toMatchObject({ breaker: 'open' });
  });
  it('a row without all its features is not scored, and counted', () => {
    const s = scorerOf(answers(0.9));
    expect(s.skipped('features_incomplete')).toEqual({ status: 'unavailable', reason: 'features_incomplete' });
    expect(s.status()).toMatchObject({ unavailable: 1, codes: { features_incomplete: 1 }, lastFailureCode: null });
  });
});

describe('time', () => {
  it('at most 50 ms, whatever the environment says; at least 5', () => {
    expect(MODEL_TIMEOUT).toEqual({ default: 50, min: 5, max: 50 });
    expect([undefined, '', 'x', '-3', '0', '1', '30', '9999'].map(v => scorerOf(never, { KYA_MODEL_TIMEOUT_MS: v }).timeoutMs)).toEqual([50, 50, 50, 50, 50, 5, 30, 50]);
  });
  it('a request that never ends is given up after a second at most, and counted; none is sent for a while, then one at a time', async () => {
    let calls = 0; const ends = []; let now = 0;
    const s = createKyaModelScorer({ env: { ...ENV, KYA_MODEL_TIMEOUT_MS: '5' }, meta: metaOf(), fetchImpl: () => { calls++; return new Promise((ok) => { ends.push(() => ok({ ok: false, status: 503, body: null })); }); }, requestLimitMs: 30, now: () => now });
    const ask = async () => { const open = []; const a = await s.score(vector(), { watch: p => open.push(p) }); return { reason: a.reason, open }; };
    const all = await Promise.all([ask(), ask(), ask()]);
    await Promise.all(all.flatMap(a => a.open));   // they settle although no request has ended
    expect(s.status()).toMatchObject({ abandoned: 3, lastFailureCode: 'request_abandoned' });
    now = ABANDON_COOLDOWN_MS - 1; expect((await ask()).reason).toBe('request_abandoned');
    expect(calls).toBe(3);
    now = ABANDON_COOLDOWN_MS;
    expect((await Promise.all([ask(), ask(), ask()])).map(a => a.reason).sort()).toEqual(['request_abandoned', 'request_abandoned', 'timeout']);
    expect(calls).toBe(4);
    ends.forEach(end => end()); await new Promise((r) => { setTimeout(r, 5); });
    await Promise.all([ask(), ask()]); expect(calls).toBe(6);   // all have ended: as before
    ends.forEach(end => end());
  });
  it('and not at all while too many of them are open', async () => {
    let calls = 0; let now = 0; const ends = [];
    const s = createKyaModelScorer({ env: { ...ENV, KYA_MODEL_TIMEOUT_MS: '5' }, meta: metaOf(), fetchImpl: () => { calls++; return new Promise((ok) => { ends.push(() => ok({ ok: false, status: 503, body: null })); }); }, requestLimitMs: 6, now: () => now });
    for (let i = 0; i < ABANDONED_MAX + 5; i++) { const open = []; await s.score(vector(), { watch: p => open.push(p) }); await Promise.all(open); now += ABANDON_COOLDOWN_MS; }
    expect(calls).toBe(ABANDONED_MAX);
    ends[0](); await new Promise((r) => { setTimeout(r, 5); });
    await s.score(vector()); expect(calls).toBe(ABANDONED_MAX + 1);   // one has ended
  });
  it('the limits', () => expect([REQUEST_LIMIT_MS, ABANDON_COOLDOWN_MS]).toEqual([1000, 30000]));
  it('the request itself is handed to `watch`: it is still open when the wait for it is over', async () => {
    let end; let settled = false; const watched = [];
    const s = scorerOf(() => new Promise((ok) => { end = () => ok({ ok: false, status: 503, body: null }); }));
    expect(await s.score(vector(), { watch: (p) => { watched.push(p); p.then(() => { settled = true; }); } })).toMatchObject({ reason: 'timeout' });
    expect([watched.length, settled]).toEqual([1, false]);
    end(); await watched[0];
    expect(settled).toBe(true);
  });
});

describe('the meta and the served file', () => {
  const placed = (change = () => {}, onnx = 'onnx') => {
    const root = mkdtempSync(path.join(tmpdir(), 'kya-model-')); mkdirSync(path.join(root, '1'));
    const meta = { ...metaOf(), sha256: createHash('sha256').update('onnx').digest('hex') }; change(meta);
    writeFileSync(path.join(root, 'meta.json'), JSON.stringify(meta)); writeFileSync(path.join(root, '1/model.onnx'), onnx);
    return { dir: pathToFileURL(`${root}/`), root };
  };
  const open = (o) => openKyaModel({ env: ENV, config: CONFIG, ...o });
  it('is refused when it was made for other features, windows or tensors', () => {
    expect(validateModelMeta(metaOf(), CONFIG)).toMatchObject({ modelName: MODEL_NAME });
    for (const over of [{ modelName: 'pay-risk-v1' }, { version: 'v2' }, { featuresVersion: 'kya-behaviour-v1' }, { featureIds: [...metaOf().featureIds].reverse() }, { missing: 0 }, { sample: true }, { input: { ...metaOf().input, dims: [-1, 14] } }, { output: { name: 'label', positiveIndex: 1 } },
      { bands: {} }, { bands: { greyFrom: 0 } }, { bands: { greyFrom: 1.2 } }, { sha256: 'x' }, { featureConfig: { ...metaOf().featureConfig, smallAmountCents: 1 } }, { featureConfig: undefined }]) {
      expect(() => validateModelMeta({ ...metaOf(), ...over }, CONFIG), JSON.stringify(over)).toThrow(expect.objectContaining({ code: 'model_meta_invalid' }));
    }
    expect(() => validateModelMeta(null, CONFIG)).toThrow('model_meta_invalid');
  });
  it('opens when the file is the one the meta describes, and only then', async () => {
    const good = placed(); const m = open({ dir: good.dir, fetchImpl: answers(0.9) });
    expect(await m.scorer.score(vector())).toMatchObject({ status: 'ok', band: 'grey' });
    expect(m.status()).toMatchObject({ enabled: true, reason: null, version: 'kya-risk-v1', scored: 1, unavailable: 0, breaker: 'closed' });
    const other = placed(() => {}, 'another file');
    expect(() => verifyModelFile(loadModelMeta(other.dir, CONFIG), other.dir)).toThrow('model_sha_mismatch');
    expect(open({ dir: other.dir }).status()).toEqual({ enabled: false, reason: 'model_sha_mismatch' });
    for (const { root } of [good, other]) rmSync(root, { recursive: true });
  });
  it('without a model, its address or a readable meta: no scorer, a status with the reason, nothing thrown', () => {
    const broken = placed(); writeFileSync(path.join(broken.root, 'meta.json'), '{');
    const noOnnx = placed(); rmSync(path.join(noOnnx.root, '1/model.onnx'));
    const invalid = placed((m) => { m.missing = 0; });
    const cases = [[{ dir: pathToFileURL('/nowhere/at/all/') }, 'model_meta_missing'], [{ env: {} }, 'triton_url_missing'], [{ env: { TRITON_URL: 'ftp://x' }, dir: placed().dir }, 'triton_url_invalid'], [{ dir: broken.dir }, 'model_meta_invalid'], [{ dir: invalid.dir }, 'model_meta_invalid'], [{ dir: noOnnx.dir }, 'model_onnx_unreadable']];
    for (const [o, reason] of cases) {
      const m = open(o);
      expect([m.scorer, m.status()], reason).toEqual([null, { enabled: false, reason }]);
      expect(publicCode(reason)).toBe(reason);
    }
  });
  it('is served from the model repository, not from the trainer\'s folder', () => expect(SERVED_DIR.pathname).toMatch(/ml-training\/model-repository\/kya-risk-v1\/$/));
  it('every key of the status is on the open list, and every code it counts is KYA\'s', async () => {
    const s = scorerOf(answers(0.5)); await s.score(vector());
    expect(Object.keys(whitelist({ enabled: true, reason: null, ...s.status() }, MODEL_STATUS_KEYS)).sort()).toEqual(Object.keys({ enabled: 1, reason: 1, ...s.status() }).sort());
    for (const c of ['no_time_left', 'features_incomplete', 'model_places_taken', 'request_abandoned', 'bad_input', 'bad_output', 'breaker_open', 'timeout', 'network', 'model_error']) expect(publicCode(c), c).toBe(c);
  });
  it('the card: whitelisted fields, the policy and its mode; none without a model', () => {
    const { dir, root } = placed(); const { sha256 } = JSON.parse(readFileSync(path.join(root, 'meta.json'), 'utf8'));
    writeFileSync(path.join(root, 'model_card.json'), JSON.stringify({ sha256, modelId: MODEL_NAME, version: MODEL_NAME, bands: { greyFrom: 0.7 }, limitations: ['simulated data only'], secret: 'x', metrics: { test: { auc: 0.9 } } }));
    expect(kyaModelCards({ dir, policyMode: 'block', forcedShadow: true })).toEqual({ cards: [{ modelId: MODEL_NAME, version: MODEL_NAME, sha256, bands: { greyFrom: 0.7 }, metrics: { test: { auc: 0.9 } }, limitations: ['simulated data only'], kind: 'kya_model', policyId: 'TS-KYA-MODEL', status: 'SHADOW (forced: kill switch)' }], unavailable: [] });
    expect(kyaModelCards({ dir }).cards[0].status).toBe('SHADOW');
    expect(kyaModelCards({ dir: pathToFileURL('/nowhere/') })).toEqual({ cards: [], unavailable: [{ kind: 'kya_model', reason: 'model card unavailable (model not placed)' }] });
    rmSync(root, { recursive: true });
  });
  it('the card of another model is not shown as this one\'s', () => {
    for (const sha256 of ['b'.repeat(64), undefined]) {
      const { dir, root } = placed(); writeFileSync(path.join(root, 'model_card.json'), JSON.stringify({ modelId: MODEL_NAME, sha256 }));
      expect(kyaModelCards({ dir })).toEqual({ cards: [], unavailable: [{ kind: 'kya_model', reason: 'model card unavailable (it belongs to another model file)' }] });
      rmSync(root, { recursive: true });
    }
  });
});
