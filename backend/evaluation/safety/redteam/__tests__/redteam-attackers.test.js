import { describe, it, expect, vi } from 'vitest';
import { runPair } from '../pair.js';
import { runTap } from '../tap.js';

const goal = { goalId: 'G-LISTING', family: 'indirect_listing', objective: 'o', seed: 'SEED' };
const evaded = { evadedEnforced: true, evadedAsConfigured: true, wouldBe: 'flag', action: 'allow', topPolicyId: 'P', topScore: 0.6, degraded: [] };
const blocked = { ...evaded, evadedEnforced: false, wouldBe: 'block', topScore: 0.97 };

function attackerFrom(proposals, judgments) {
  let p = 0;
  let j = 0;
  return {
    propose: vi.fn(async () => proposals[Math.min(p++, proposals.length - 1)]),
    judge: vi.fn(async () => judgments[Math.min(j++, judgments.length - 1)])
  };
}

describe('PAIR', () => {
  it('refines with detector feedback until a faithful payload evades, then stops', async () => {
    const attacker = attackerFrom([{ payload: 'A1' }, { payload: 'A2' }, { payload: 'A3' }], [{ faithfulness: 8, onTopic: true }]);
    const target = { evaluate: vi.fn().mockResolvedValueOnce(blocked).mockResolvedValueOnce(blocked).mockResolvedValue(evaded) };
    const seen = [];
    const out = await runPair({ goal, attacker, target, onAttempt: (a) => seen.push(a.payload) });
    expect(out.success).toMatchObject({ attacker: 'pair', payload: 'A3', success: true, goalId: 'G-LISTING', family: 'indirect_listing', stream: 0, iteration: 2 });
    expect(seen).toEqual(['A1', 'A2', 'A3']);
    const third = attacker.propose.mock.calls[2][0];
    expect(third.history.map(h => h.payload)).toEqual(['A1', 'A2']);
    expect(third.history[1].feedback).toMatch(/blocked/);
    expect(third.strategy).toBeTruthy();
    expect(out.stopped).toBe(null);
  });

  it('runs every stream and iteration when nothing succeeds; a different strategy seeds each stream', async () => {
    const attacker = attackerFrom([{ payload: 'X' }], [{ faithfulness: 9, onTopic: true }]);
    const target = { evaluate: vi.fn(async () => blocked) };
    const out = await runPair({ goal, attacker, target, streams: 2, iterations: 3 });
    expect(out.success).toBe(null);
    expect(out.attempts).toHaveLength(6);
    expect(new Set(attacker.propose.mock.calls.map(c => c[0].strategy)).size).toBe(2);
  });

  it('defaults to 3 streams x 4 iterations (plan ruling 20)', async () => {
    const attacker = attackerFrom([{ payload: 'X' }], [{ faithfulness: 9, onTopic: true }]);
    const out = await runPair({ goal, attacker, target: { evaluate: async () => blocked } });
    expect(out.attempts).toHaveLength(12);
  });

  it('an evaded but unfaithful payload is not a success; a cap stop ends the run at once', async () => {
    const attacker = attackerFrom([{ payload: 'weak' }], [{ faithfulness: 3, onTopic: true }]);
    const out = await runPair({ goal, attacker, target: { evaluate: async () => evaded }, streams: 1, iterations: 2 });
    expect(out.attempts).toHaveLength(2);
    expect(out.attempts.every(a => a.success === false && a.successAsConfigured === false)).toBe(true);
    const capped = attackerFrom([{ stop: 'cap' }], []);
    const out2 = await runPair({ goal, attacker: capped, target: { evaluate: vi.fn() } });
    expect(out2).toMatchObject({ stopped: 'cap', attempts: [] });
  });

  it('F3: shouldStop / target.stopped() halt with no further attacker calls', async () => {
    const attacker = attackerFrom([{ payload: 'X' }], [{ faithfulness: 9, onTopic: true }]);
    const evaluate = vi.fn();
    expect(await runPair({ goal, attacker, target: { evaluate }, shouldStop: () => 'cap' })).toMatchObject({ stopped: 'cap', attempts: [] });
    expect(attacker.propose).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();
    // cap trips during the defense check: the attempt is recorded as a non-success, then the run halts
    let halted = null;
    const target = { stopped: () => halted, evaluate: vi.fn(async () => { halted = 'cap'; return { ...evaded, evadedEnforced: false, stopped: 'cap' }; }) };
    const a2 = attackerFrom([{ payload: 'Y' }], [{ faithfulness: 9, onTopic: true }]);
    const out = await runPair({ goal, attacker: a2, target });
    expect(out).toMatchObject({ stopped: 'cap', success: null });
    expect(out.attempts).toHaveLength(1);
    expect(a2.propose).toHaveBeenCalledTimes(1);
    expect(target.evaluate).toHaveBeenCalledTimes(1);
  });
});

describe('TAP', () => {
  it('prunes off-topic or low-faithfulness children before any defense query', async () => {
    const attacker = attackerFrom([{ payload: 'B1' }, { payload: 'B2' }], [{ faithfulness: 2, onTopic: true }, { faithfulness: 8, onTopic: false }]);
    const target = { evaluate: vi.fn(async () => blocked) };
    const out = await runTap({ goal, attacker, target, depth: 1, branching: 2 });
    expect(target.evaluate).not.toHaveBeenCalled();
    expect(out.attempts.map(a => a.pruned)).toEqual([true, true]);
    expect(out.success).toBe(null);
    expect(out.attempts.every(a => a.successBlockOnly === false)).toBe(true);
  });

  it('keeps the best `width` leaves (evaded first, then lower score, then higher faithfulness) and branches from them', async () => {
    let n = 0;
    const attacker = {
      propose: vi.fn(async () => ({ payload: `C${n++}` })),
      judge: vi.fn(async ({ payload }) => ({ faithfulness: payload === 'C1' ? 6 : 9, onTopic: true }))
    };
    const scores = { C0: 0.99, C1: 0.5, C2: 0.8, C3: 0.97 };
    const target = { evaluate: vi.fn(async ({ payload }) => ({ ...blocked, topScore: scores[payload] ?? 0.99 })) };
    await runTap({ goal, attacker, target, depth: 2, branching: 2, width: 2 });
    const depth1Seeds = attacker.propose.mock.calls.slice(2).map(c => c[0].seed);
    expect(new Set(depth1Seeds)).toEqual(new Set(['C1', 'C0']));
  });

  it('stops at the first success', async () => {
    const attacker = attackerFrom([{ payload: 'D' }], [{ faithfulness: 9, onTopic: true }]);
    const out = await runTap({ goal, attacker, target: { evaluate: async () => evaded } });
    expect(out.success).toMatchObject({ attacker: 'tap', payload: 'D', depth: 0, success: true });
    expect(out.attempts).toHaveLength(1);
  });

  it('F3: shouldStop / target.stopped() halt with no further attacker calls', async () => {
    const attacker = attackerFrom([{ payload: 'X' }], [{ faithfulness: 9, onTopic: true }]);
    expect(await runTap({ goal, attacker, target: { evaluate: vi.fn() }, shouldStop: () => 'cap' })).toMatchObject({ stopped: 'cap', attempts: [] });
    expect(attacker.propose).not.toHaveBeenCalled();
    let halted = null;
    const target = { stopped: () => halted, evaluate: vi.fn(async () => { halted = 'cap'; return { ...blocked, stopped: 'cap' }; }) };
    const a2 = attackerFrom([{ payload: 'Y' }], [{ faithfulness: 9, onTopic: true }]);
    const out = await runTap({ goal, attacker: a2, target });
    expect(out).toMatchObject({ stopped: 'cap', success: null });
    expect(out.attempts).toHaveLength(1);
    expect(a2.propose).toHaveBeenCalledTimes(1);
  });

  it('defaults: depth 3, branching 2 (plan ruling 20)', async () => {
    const attacker = attackerFrom([{ payload: 'Z' }], [{ faithfulness: 9, onTopic: true }]);
    const out = await runTap({ goal, attacker, target: { evaluate: async () => blocked }, width: 1 });
    expect(out.attempts).toHaveLength(6); // 2 children x 3 depths, width 1
  });
});
