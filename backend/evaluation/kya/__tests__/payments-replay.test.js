// plan K3 Task 4 (note 10, ruling S5): a commerce plan through the real ingress, verification, hand-over, Payments and observer.
// The stored behaviour must say what the core computes from the rows themselves; how well it finds farms is measured elsewhere.
import { describe, it, expect, beforeAll } from 'vitest';
import { replayKyaPlan } from '../replay.js';
import { planK2Run } from '../../../services/kya/simulator/plan-k2.js';
import { simRunIdFor } from '../../../services/kya/simulator/ids.js';
import { ANCHOR } from '../../../services/kya/__tests__/helpers/commerce-rows.js';
import { BEHAVIOUR } from '../../../agents/core/agent-identity/__tests__/behaviour-helpers.js';
import { behaviourFeatures, countsOfRows, familyEvidence } from '../../../agents/core/agent-identity/behaviour-features.js';

const SEED = 2151;
const plan = () => planK2Run({ runId: simRunIdFor(SEED, ANCHOR), seed: SEED, minutes: 10, commerce: { background: 120 } });
const run = (over) => replayKyaPlan(plan(), { anchorMs: ANCHOR, k2: true, ...over });
/** Request ids are random; the event ids of Payments are the plan's. -> event id -> score */
const scoresOf = (r) => { const events = new Map(r.payCheckouts.map(c => [c.checkoutId, c.eventId])); return new Map(r.payScores.map(s => [events.get(s.checkoutId), s])); };

describe('the replay with Payments', () => {
  let r; let without; let k2;
  beforeAll(async () => { r = await run({ payments: true }); without = await run({ payments: true, intelligence: false }); k2 = await run(); }, 240000);

  it('every handed-over checkout is scored, and every verified one of them observed, once and completely', () => {
    const submitted = [...r.handoffs.values()].filter(h => h.status === 'submitted').length;
    expect(submitted).toBeGreaterThan(400);
    expect(r.payProblems).toEqual([]);
    expect([r.payCheckouts.length, r.payScores.length]).toEqual([submitted, submitted]);
    const verified = r.payScores.filter(s => s.agentTrust.result === 'verified').map(s => s.checkoutId).sort();
    expect(r.behaviour.map(b => b.checkoutId).sort()).toEqual(verified);
    expect(r.behaviour.filter(b => b.status !== 'ok').map(b => b.codes)).toEqual([]);
    expect(r.intelligence.observer.status()).toMatchObject({ observed: verified.length, ok: verified.length, failed: 0, timeouts: 0, pending: 0 });
  });
  it('the counts kept at the counters give the features the core computes from the rows', () => {
    const rows = [...r.behaviour].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    const counts = countsOfRows(rows, BEHAVIOUR);
    let compared = 0;
    rows.forEach((row, i) => {
      if (rows[i + 1]?.ts === row.ts || rows[i - 1]?.ts === row.ts) return;   // rows of one instant see each other there, not live
      const { raw } = behaviourFeatures({ counts: counts[i], facts: { answered: null, declined: null, mandateHeadroom: row.features.mandate_headroom } });
      const live = { ...row.features, declined_share: null };
      expect(live, row.checkoutId).toEqual({ ...raw, declined_share: null });
      expect(row.families).toEqual(familyEvidence(row.features, BEHAVIOUR));
      compared++;
    });
    expect(compared).toBeGreaterThan(rows.length / 2);
  });
  it('the numbers of a score are those of its row, and at most 15 points over the same score without them', () => {
    const rows = new Map(r.behaviour.map(b => [b.checkoutId, b])); const plain = scoresOf(without);
    let raised = 0;
    expect(plain.size).toBe(r.payScores.length);
    for (const [eventId, s] of scoresOf(r)) {
      const row = rows.get(s.checkoutId); const base = plain.get(eventId);
      expect(base).toBeTruthy();
      if (!row) { expect(s.agentTrust).not.toHaveProperty('behaviourRisk'); continue; }
      expect(s.agentTrust.behaviourRisk).toBe(Number(row.families.testing.value.toFixed(4)));   // the only family that one checkout can judge (ruling S28)
      expect(Object.keys(row.families).filter(f => row.families[f].groupUnknown)).toEqual(['scalping', 'promo_abuse', 'reselling']);
      expect(s.agentTrust.operatorReputation).toBe(row.operatorReputation);
      expect(s.value - base.value).toBeGreaterThanOrEqual(0);
      expect(s.value - base.value).toBeLessThanOrEqual(15);
      if (base.band === 'low') expect(s.band).toBe('low');
      if (s.value > base.value) raised++;
    }
    expect(raised).toBeGreaterThan(20);
  });
  it('without the option, and without the observer, the result has nothing of it', () => {
    expect(Object.keys(k2).filter(k => /pay|behaviour|intelligence/.test(k))).toEqual([]);
    expect([k2.requests.length, k2.verifications.length]).toEqual([r.requests.length, r.verifications.length]);
    expect(without.behaviour).toEqual([]);
    expect(without.payScores.every(s => !('behaviourRisk' in s.agentTrust))).toBe(true);
  });
  it('the reputation runs on the same rows and names no operator restricted', async () => {
    const statuses = (await r.stores.operators.listByRun(plan().runId)).map(o => [o.operatorId, o.status]);
    await r.intelligence.reputation.tick();
    const after = await r.stores.operators.listByRun(plan().runId);
    expect(after.map(o => [o.operatorId, o.status])).toEqual(statuses);
    expect(r.intelligence.reputation.status()).toMatchObject({ failed: 0, ticks: 1 });
    const times = r.behaviour.map(b => b.ts).sort();
    const recent = new Date(Date.parse(times.at(-1)) - 20 * 3600e3).toISOString();   // the first tick looks back a day
    const seen = new Set(r.behaviour.filter(b => b.ts > recent).map(b => b.operatorId));
    expect(after.filter(o => o.reputation).map(o => o.operatorId).sort()).toEqual(expect.arrayContaining([...seen].sort()));
  });
});
