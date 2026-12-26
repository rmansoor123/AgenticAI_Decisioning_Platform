// The Trust & Safety Command Center says when a local, not calibrated model answers in place of OpenAI.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { localLayers } from '../../../../src/components/trust-safety/localModel.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');

describe('localLayers', () => {
  it('names installed layers whose status speaks of a local model or of a missing service, and nothing else', () => {
    expect(localLayers([
      { name: 'rules', installed: true, reason: null },
      { name: 'llm_judge', installed: true, reason: 'local model, not calibrated (qwen2.5:7b)' },
      { name: 'moderation', installed: true, reason: 'not available: OpenAI moderation cannot be asked and Llama Guard is not installed' },
      { name: 'whitebox', installed: false, reason: 'off' }
    ])).toEqual([
      { name: 'llm_judge', note: 'local model, not calibrated (qwen2.5:7b)' },
      { name: 'moderation', note: 'not available: OpenAI moderation cannot be asked and Llama Guard is not installed' }
    ]);
    expect(localLayers(undefined)).toEqual([]);
  });
  it('is shown where the safety status is shown', () => {
    expect(read('pages/TrustSafetyCommandCenter.jsx')).toContain('<LocalModelNotice layerStatus={status?.layerStatus} />');
    expect(read('components/trust-safety/VerdictView.jsx')).toContain('l.uncalibrated');
  });
});
