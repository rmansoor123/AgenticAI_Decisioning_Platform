import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { paymentsModelCards } from '../model/card.js';
import { STAGING_DIR, SERVED_DIR } from '../model/model-meta.js';

describe('paymentsModelCards', () => {
  it('reads the staging card: whitelisted keys, forced shadow status, label noise kept', () => {
    const { cards, unavailable } = paymentsModelCards({ dir: STAGING_DIR, policyMode: 'block', forcedShadow: true });
    expect(unavailable).toEqual([]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: 'payments_model', policyId: 'TS-PAY-MODEL', modelId: 'pay-risk-v1' });
    expect(cards[0].status).toMatch(/forced/);
    expect(cards[0].labelNoise).toBeTypeOf('object');
    expect(cards[0].bands).toEqual({ greyFrom: 10, highFrom: 71 });
    expect(Object.keys(cards[0]).includes('mode')).toBe(false);
  });
  it('follows the policy mode when not forced', () => {
    expect(paymentsModelCards({ dir: STAGING_DIR, policyMode: 'shadow' }).cards[0].status).toBe('SHADOW');
  });
  it('a missing or unplaced model degrades to unavailable without throwing', () => {
    const d = pathToFileURL(mkdtempSync(path.join(tmpdir(), 'paycard-')) + path.sep);
    expect(paymentsModelCards({ dir: d })).toEqual({ cards: [], unavailable: [{ kind: 'payments_model', reason: 'model card unavailable (model not placed)' }] });
    expect(SERVED_DIR.href.endsWith('/')).toBe(true);
  });
});
