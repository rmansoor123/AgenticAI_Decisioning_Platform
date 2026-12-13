import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { ATO_WEIGHTS, createAtoScorer, loadAtoWeights } from '../scoring.js';

describe('ATO scoring wiring', () => {
  it('loads and validates the versioned weights', () => {
    expect(ATO_WEIGHTS.version).toBe('ato-weights-v1');
    expect(ATO_WEIGHTS.featuresVersion).toBe('ato-features-v1');
    expect(ATO_WEIGHTS.weights.campaign_infra).toBe(0);
  });
  it('bands come from the ThresholdManager values, falling back to 31/66', () => {
    expect(createAtoScorer({ getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80, ESCALATE_MIN_RISK: 60 }) }).bands()).toEqual({ greyFrom: 31, highFrom: 80 });
    expect(createAtoScorer({ getThresholds: () => { throw new Error('db down'); } }).bands()).toEqual({ greyFrom: 31, highFrom: 66 });
  });
  it('loadAtoWeights reports a missing, malformed or invalid weights file by code (m8)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ato-weights-'));
    const file = (name, body) => { const p = path.join(dir, name); writeFileSync(p, body); return pathToFileURL(p); };
    expect(() => loadAtoWeights(pathToFileURL(path.join(dir, 'missing.json')))).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => loadAtoWeights(file('bad.json', '{ not json'))).toThrow(expect.objectContaining({ code: 'weights_parse' }));
    expect(() => loadAtoWeights(file('schema.json', JSON.stringify({ version: 'v', featuresVersion: 'ato-features-v1', weights: {} })))).toThrow(expect.objectContaining({ code: 'weights_schema' }));
    expect(loadAtoWeights()).toEqual(ATO_WEIGHTS);
  });
});
