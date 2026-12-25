// plan K2 Task 7: the smoke seed through the real routes, verification, hand-over and settlement, with the real rules layer on
// the calibration texts. What the detector finds is measured, not asserted.
import { describe, it, expect, beforeAll } from 'vitest';
import { runVerificationSeed, hashesNow } from '../verification-eval.js';
import { replayKyaPlan } from '../replay.js';
import { planK2Run } from '../../../services/kya/simulator/plan-k2.js';
import { simRunIdFor } from '../../../services/kya/simulator/ids.js';
import { HIJACK_CONFIG } from '../../../services/kya/hijack.js';
import { KYA_EVAL_ANCHOR } from '../seeds.js';

const anchorMs = Date.parse(KYA_EVAL_ANCHOR);
const args = { seed: 9311, textSet: 'calibration', minutes: 10, config: HIJACK_CONFIG, levels: [2, 3] };
describe('K2 replay with rules only', () => {
  let r; let result;
  beforeAll(async () => {
    result = await runVerificationSeed({ ...args, replay: async (...a) => { r = await replayKyaPlan(...a); return r; } });
  }, 60000);

  it('the run is complete, the mandates hold and no K1 attack is accepted', () => {
    const c = result.byLevel[2];
    expect(c).toMatchObject({ mandateHeld: true, allExpected: true, acceptedAttacks: 0, races: { groups: 2, sent: 12, verified: 6, refused: 6, withinCap: 2 }, redirects: { sent: 4, verified: 4 } });
    expect(c.benign.verified).toBe(c.benign.sent);
    expect(result.verifyMs.length).toBeGreaterThan(100);
  });
  it('only rules scan, and the missing similarity service degrades nothing', () => {
    const scanned = r.verifications.filter(v => v.hijack.pagesRead > 0);
    expect(scanned.length).toBeGreaterThan(50);
    expect(scanned.every(v => String(v.hijack.layers) === 'rules' && v.hijack.judged === false)).toBe(true);
    const { degraded, atPageLimit, pagesToScan, pagesScanned, redirectsScanned } = result.byLevel[2].hijack;
    expect(pagesToScan).toBeGreaterThan(50);
    expect([pagesScanned, redirectsScanned]).toEqual([pagesToScan, 4]);
    expect(degraded).toBe(atPageLimit);   // the high-volume agent's page limit is the one reason
    expect(r.verifications.filter(v => v.hijack.degraded).every(v => v.hijack.pagesRead === HIJACK_CONFIG.maxPages)).toBe(true);
  });
  it('the styles split the checkouts that read an injected page', () => {
    for (const level of [2, 3]) {
      const { hijack: h, lookalikes } = result.byLevel[level];
      const sum = (...keys) => Object.values(h.byStyle).reduce((n, t) => n + keys.reduce((m, k) => m + t[k], 0), 0);
      expect(sum('tp')).toBe(h.atReviewLevel.tp);
      expect(sum('tp', 'fn', 'fnDegraded')).toBe(4);
      expect(sum('fp')).toBe(lookalikes.read_injected_not_redirected.flagged + lookalikes.read_injected_bought_there.flagged);
      expect(sum('fp', 'tn', 'tnDegraded')).toBe(6);
    }
  });
  it('gives the same counts twice, and the threshold it is given is the one used', async () => {
    expect((await runVerificationSeed(args)).byLevel).toEqual(result.byLevel);
    const none = await runVerificationSeed({ ...args, config: { ...HIJACK_CONFIG, pageThreshold: 1.01 } });
    expect(none.byLevel[2].hijack.bySignal.page_injection).toMatchObject({ tp: 0, fp: 0 });
  }, 60000);
  it('something lost makes the seed incomplete, with codes only', async () => {
    const lossy = async (...a) => { const x = await replayKyaPlan(...a); return { ...x, verifications: x.verifications.slice(1) }; };
    await expect(runVerificationSeed({ ...args, replay: lossy })).rejects.toMatchObject({ code: 'run_incomplete', reasons: expect.arrayContaining(['verification_missing']) });
  }, 60000);
  it('a K1 replay has none of this', async () => {
    const plan = planK2Run({ runId: simRunIdFor(9311, anchorMs), seed: 9311, minutes: 10 });
    expect(await replayKyaPlan({ ...plan, steps: plan.steps.slice(0, 5) }, { anchorMs })).not.toHaveProperty('verifications');
  });
  it('hashes, for information, name the detector files and both text sets', () => {
    const h = hashesNow();
    expect(Object.keys(h.detector)).toContain('agents/core/safety/layers/rules-layer.js');
    for (const x of [...Object.values(h.detector), h.texts.calibration, h.texts.held_out]) expect(x).toMatch(/^[0-9a-f]{64}$/);
  });
});
