// Plan P3 ruling 7: the simulated issuer decides from evidence strength plus a seeded roll, deterministically, for simulated
// disputes only, from the submitted packet's cited facts; it never reads ground truth.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { createSimulatedIssuerDecider, decisionRoll, winProbability, ISSUER_DECISION_MODEL } from '../simulator/issuer-decision.js';
import { FACT_KINDS } from '../../../agents/core/payment-risk/representment.js';
import { disputeIdFor } from '../disputes/ids.js';

const facts = (favorable) => FACT_KINDS.map((kind, i) => ({ id: `F${i + 1}`, kind, value: kind === 'three_ds' ? (favorable ? 'frictionless' : 'not_attempted') : kind === 'liability_shift' ? favorable : kind === 'cvv_result' || kind === 'avs_country' ? 'match' : favorable ? 5 : 0, available: kind !== 'delivery' }));
const all = FACT_KINDS.map((_, i) => `F${i + 1}`);
const dispute = (id, over = {}) => ({ disputeId: id, simulated: true, reasonCategory: 'fraud', submission: { citedFactIds: all }, ...over });

describe('simulated issuer decision', () => {
  it('is deterministic per dispute and bounded', () => {
    const id = disputeIdFor('PDR-X-000001');
    const d = createSimulatedIssuerDecider();
    expect(d.decide({ dispute: dispute(id), evidence: { facts: facts(true) } })).toEqual(d.decide({ dispute: dispute(id), evidence: { facts: facts(true) } }));
    expect(decisionRoll(id)).toBeGreaterThanOrEqual(0);
    expect(decisionRoll(id)).toBeLessThan(1);
    expect(winProbability(0)).toBe(0.05);
    expect(winProbability(1)).toBeCloseTo(0.9, 10);
    expect(winProbability(7)).toBe(0.9);
    expect(ISSUER_DECISION_MODEL.version).toBe('sim-issuer-decision-v1');
  });
  it('strong cited evidence wins far more often than weak (200 disputes each)', () => {
    const d = createSimulatedIssuerDecider();
    const rate = (favorable) => Array.from({ length: 200 }, (_, i) => d.decide({ dispute: dispute(disputeIdFor(`PDR-R-${i}`)), evidence: { facts: facts(favorable) } })).filter(x => x.outcome === 'won').length / 200;
    expect(rate(true)).toBeGreaterThan(0.75);
    expect(rate(false)).toBeLessThan(0.45);
  });
  it('only cited facts count; non-simulated, unsubmitted or evidence-less disputes get no decision', () => {
    const d = createSimulatedIssuerDecider();
    const id = disputeIdFor('PDR-X-000002');
    expect(d.decide({ dispute: dispute(id, { submission: { citedFactIds: [] } }), evidence: { facts: facts(true) } }).strength).toBe(0);
    expect(d.decide({ dispute: dispute(id, { simulated: false }), evidence: { facts: facts(true) } })).toBeNull();
    expect(d.decide({ dispute: dispute(id, { submission: null }), evidence: { facts: facts(true) } })).toBeNull();
    expect(d.decide({ dispute: dispute(id), evidence: null })).toBeNull();
  });
  it('the roll is sha256("issuer-decision:v1:" + disputeId) as a uniform [0, 1) number; won iff roll < p(win)', async () => {
    const { createHash } = await import('crypto');
    const id = disputeIdFor('PDR-X-000003');
    const hex = createHash('sha256').update(`issuer-decision:v1:${id}`).digest('hex');
    expect(decisionRoll(id)).toBe(parseInt(hex.slice(0, 12), 16) / 2 ** 48);
    const d = createSimulatedIssuerDecider();
    const r = d.decide({ dispute: dispute(id), evidence: { facts: facts(true) } });
    expect(r.outcome).toBe(decisionRoll(id) < winProbability(r.strength) ? 'won' : 'lost');
    expect(r.model).toBe('sim-issuer-decision-v1');
  });
  it('ignores any strength field the analyst could send: strength comes from the stored facts and cited ids only', () => {
    const d = createSimulatedIssuerDecider();
    const id = disputeIdFor('PDR-X-000004');
    const forged = dispute(id, { submission: { citedFactIds: [], strength: 1 }, strength: 1 });
    expect(d.decide({ dispute: forged, evidence: { facts: facts(true), manualStrength: 1 } }).strength).toBe(0);
  });
  it('never imports the ground-truth store (label wall)', () => {
    const src = readFileSync(new URL('../simulator/issuer-decision.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/ground-truth|pay_ground_truth|labels/);
  });
});
