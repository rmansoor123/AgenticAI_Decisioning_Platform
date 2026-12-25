// backend/evaluation/kya/__tests__/paired-decision.test.js
import { describe, it, expect } from 'vitest';
import { pairedDecision, RECOGNITION_LEVELS } from '../friendly-fraud/paired-decision.js';
import { buildAgentFacts } from '../../../services/payments/disputes/evidence.js';
import { decisionRoll, winProbability } from '../../../services/payments/simulator/issuer-decision.js';
import { EVIDENCE_WEIGHTS } from '../../../services/payments/disputes/evidence-config.js';

const GOOD = { agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', charged_account: 'same', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: 1 };
const run = (recognition, agent, i, category = 'fraud') => {
  const facts = [{ id: 'F1', kind: 'three_ds', value: 'frictionless', available: true }, ...buildAgentFacts(agent)];
  return pairedDecision({ disputeId: `PDS-${i}`, facts, category, baseCites: ['F1'], agentCites: facts.slice(1).map(f => f.id), weights: EVIDENCE_WEIGHTS, recognition, rollOf: decisionRoll, winProbabilityOf: winProbability });
};
const ids = Array.from({ length: 200 }, (_, i) => i);
describe('paired decision', () => {
  it('control: at recognition 0 both arms are identical', () => { for (const i of ids) { const r = run(0, GOOD, i); expect(r.with).toEqual(r.without); } });
  it('evidence that does not support changes nothing at any level', () => { for (const level of RECOGNITION_LEVELS) for (const i of ids) { const r = run(level, { ...GOOD, mandate_scope: 'out_of_scope' }, i); expect(r.with).toEqual(r.without); } });
  it('a higher level never loses a case the lower one won (same roll)', () => { for (const i of ids) { const won = RECOGNITION_LEVELS.map(l => Number(run(l, GOOD, i).with.won)); expect(won).toEqual([...won].sort()); } });
  it('supporting evidence does change decisions above 0 (the control is not vacuous)', () => {
    expect(ids.filter(i => run(1, GOOD, i).with.won !== run(1, GOOD, i).without.won).length).toBeGreaterThan(20);
    expect(run(1, GOOD, 1).supports).toBe(true);
  });
});
