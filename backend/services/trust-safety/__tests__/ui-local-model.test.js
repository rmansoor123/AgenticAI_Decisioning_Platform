// The Trust & Safety Command Center says which layers a local, not calibrated model answers and which do not answer at all.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { localLayers } from '../../../../src/components/trust-safety/localModel.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');

describe('localLayers', () => {
  it('keeps layers a local model answers apart from layers that do not answer', () => {
    expect(localLayers([
      { name: 'rules', installed: true, reason: null },
      { name: 'similarity', installed: true, reason: 'vector service unreachable at startup' },
      { name: 'llm_judge', installed: true, reason: 'local model, not calibrated (qwen2.5:7b, chosen in the settings)' },
      { name: 'moderation', installed: true, reason: 'not available: OpenAI has no credit and Llama Guard is not installed' },
      { name: 'whitebox', installed: false, reason: 'off' }
    ])).toEqual({
      answered: [{ name: 'llm_judge', note: 'qwen2.5:7b, chosen in the settings' }],
      missing: [{ name: 'moderation', note: 'OpenAI has no credit and Llama Guard is not installed' }]
    });
    expect(localLayers(undefined)).toEqual({ answered: [], missing: [] });
  });
});
describe('the notice', () => {
  it('claims nothing about OpenAI itself: the reason stands with the layer, from the status', () => {
    const notice = read('components/trust-safety/LocalModelNotice.jsx');
    expect(notice).not.toMatch(/OpenAI/);
    expect(notice).toContain('A local model answers some safety layers. The thresholds were not calibrated for it.');
    expect(notice).toContain('These safety layers do not answer now.');
  });
  it('is shown where the safety status is shown', () => {
    expect(read('pages/TrustSafetyCommandCenter.jsx')).toContain('<LocalModelNotice layerStatus={status?.layerStatus} />');
    expect(read('components/trust-safety/VerdictView.jsx')).toContain('l.uncalibrated');
  });
});
