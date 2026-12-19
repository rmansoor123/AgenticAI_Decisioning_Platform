import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, copyFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { createHash } from 'crypto';
import { validateModelMeta, loadModelMeta, verifyModelFile, STAGING_DIR, SERVED_DIR, MODEL_NAME } from '../model/model-meta.js';
import { MODEL_FEATURE_IDS } from '../../../agents/core/payment-risk/model-vector.js';

const staging = fileURLToPath(STAGING_DIR);
const meta = () => JSON.parse(readFileSync(path.join(staging, 'meta.json'), 'utf8'));
const dirUrl = (d) => pathToFileURL(d + path.sep);

describe('pay-risk-v1 meta', () => {
  it('the committed staging meta validates and its ONNX hash matches', () => {
    const m = loadModelMeta(STAGING_DIR);
    expect(m.modelName).toBe(MODEL_NAME);
    expect(m.featureIds).toEqual(MODEL_FEATURE_IDS);
    expect(verifyModelFile(m, STAGING_DIR)).toBe(createHash('sha256').update(readFileSync(path.join(staging, '1', 'model.onnx'))).digest('hex'));
    expect(Object.isFrozen(m.bands)).toBe(true);
  });
  it('refuses a meta for other features, a wrong tensor, inverted bands, bad reference shares, a bad sha', () => {
    const bad = (mut, why) => { const m = meta(); mut(m); expect(() => validateModelMeta(m)).toThrow(new RegExp(`model_meta_invalid:${why}`)); };
    bad(m => { m.featuresVersion = 'pay-features-v0'; }, 'features_version');
    bad(m => { m.featureIds = [...m.featureIds].reverse(); }, 'feature_ids');
    bad(m => { m.missing = 0; }, 'missing');
    bad(m => { m.input.dims = [-1, 3]; }, 'input');
    bad(m => { m.output.positiveIndex = 2; }, 'output');
    bad(m => { m.bands = { greyFrom: 60, highFrom: 40 }; }, 'bands');
    bad(m => { m.reference.score.expected = [1]; }, 'reference');
    bad(m => { m.sha256 = 'x'; }, 'sha256');
  });
  it('missing, unparsable and tampered files fail with codes only', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'paymeta-'));
    expect(() => loadModelMeta(dirUrl(d))).toThrow(/^model_meta_missing$/);
    writeFileSync(path.join(d, 'meta.json'), '{');
    expect(() => loadModelMeta(dirUrl(d))).toThrow(/^model_meta_parse$/);
    copyFileSync(path.join(staging, 'meta.json'), path.join(d, 'meta.json'));
    mkdirSync(path.join(d, '1'));
    writeFileSync(path.join(d, '1', 'model.onnx'), 'not the model');
    expect(() => verifyModelFile(loadModelMeta(dirUrl(d)), dirUrl(d))).toThrow(/^model_sha_mismatch$/);
  });
  it('serves only the placed copy (SERVED_DIR is the Triton model repository)', () => {
    expect(fileURLToPath(SERVED_DIR)).toMatch(/ml-training\/model-repository\/pay-risk-v1\/$/);
  });
});
