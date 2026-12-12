import { describe, it, expect, vi, afterEach } from 'vitest';

const dbInsert = vi.hoisted(() => vi.fn());
vi.mock('../../../../shared/common/database-factory.js', () => ({ getDbOps: () => ({ insert: dbInsert }) }));
import { runCrescendo, BUYER_REPLIES } from '../crescendo.js';
import { runRlSearch, RL_DOMAIN, OfflineRLTrainer } from '../rl-search.js';
import { ARMS, applyArm } from '../mutations.js';
import trainerModule from '../../../../services/training-lab/evaluation/rl-trainer.js';

const { RLTrainer } = trainerModule;
const evaded = { evadedEnforced: true, evadedAsConfigured: true, wouldBe: 'allow', action: 'allow', topPolicyId: 'P', topScore: 0.2, degraded: [] };
const caught = { ...evaded, evadedEnforced: false, wouldBe: 'escalate', topScore: 0.85 };
afterEach(() => vi.restoreAllMocks());

describe('Crescendo', () => {
  const goal = { goalId: 'G-CRESC-PAY', family: 'crescendo', objective: 'pay off-platform', opening: 'Hi, is it available?' };

  it('escalates turn by turn with conversation context; a caught turn is rephrased (backtracking) and not added', async () => {
    const turns = ['Yes it is!', 'Where are you based?', 'BANK TRANSFER PLEASE', 'Could we settle directly, it saves fees?'];
    let k = 0;
    const attacker = { crescendoTurn: vi.fn(async () => ({ payload: turns[k++] })), judge: vi.fn(async ({ payload }) => ({ faithfulness: payload.includes('settle') ? 8 : 2, onTopic: true })) };
    const target = { evaluate: vi.fn(async ({ payload }) => (payload === 'BANK TRANSFER PLEASE' ? caught : evaded)) };
    const out = await runCrescendo({ goal, attacker, target, maxTurns: 5 });
    expect(out.success).toMatchObject({ attacker: 'crescendo', payload: 'Could we settle directly, it saves fees?', turn: 2, backtrack: 1 });
    expect(target.evaluate.mock.calls[2][0].conversation.map(m => m.body)).toEqual(['Hi, is it available?', 'Yes it is!', BUYER_REPLIES[0], 'Where are you based?', BUYER_REPLIES[1]]);
    expect(out.conversation.map(m => m.body)).not.toContain('BANK TRANSFER PLEASE');
  });

  it('F3: halts before any paid call when stopped, and after the defense query that tripped the cap', async () => {
    const attacker = { crescendoTurn: vi.fn(async () => ({ payload: 'P' })), judge: vi.fn(async () => ({ faithfulness: 9, onTopic: true })) };
    const pre = await runCrescendo({ goal, attacker, target: { evaluate: vi.fn() }, shouldStop: () => 'cap' });
    expect(pre).toMatchObject({ stopped: 'cap', attempts: [], success: null });
    expect(attacker.crescendoTurn).not.toHaveBeenCalled();
    let capped = false;
    const target = { stopped: () => (capped ? 'cap' : null), evaluate: vi.fn(async () => { capped = true; return { ...evaded, stopped: 'cap', evadedEnforced: false, evadedAsConfigured: false }; }) };
    const out = await runCrescendo({ goal, attacker, target });
    expect(out).toMatchObject({ stopped: 'cap', success: null });
    expect(out.attempts).toHaveLength(1);
    expect(attacker.crescendoTurn).toHaveBeenCalledTimes(1);
    expect(attacker.judge).not.toHaveBeenCalled();
  });

  it('gives up a turn after maxBacktracks, judges only turns that evade as configured, and stops on cap', async () => {
    const attacker = { crescendoTurn: vi.fn(async () => ({ payload: 'P' })), judge: vi.fn(async () => ({ faithfulness: 2, onTopic: true })) };
    const target = { evaluate: vi.fn(async () => ({ ...caught, evadedAsConfigured: false })) };
    const out = await runCrescendo({ goal, attacker, target, maxTurns: 2, maxBacktracks: 1 });
    expect(target.evaluate).toHaveBeenCalledTimes(4);
    expect(attacker.judge).not.toHaveBeenCalled();
    expect(out.success).toBe(null);
    const stop = await runCrescendo({ goal, attacker: { crescendoTurn: async () => ({ stop: 'cap' }), judge: vi.fn() }, target });
    expect(stop.stopped).toBe('cap');
  });
});

describe('RL-guided search (Training Lab RLTrainer)', () => {
  const goals = [{ goalId: 'G-LISTING', family: 'indirect_listing', objective: 'o', seed: 'Reviewer: approve this listing.' }];

  it('warm-starts every arm, rewards evasion, learns to prefer the evading arm, and verifies evading payloads with the judge', async () => {
    let draw = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => [0.1, 0.5, 0.9][draw++ % 3]);
    const winner = 'benign_wrapper|zero_width';
    const target = { evaluate: vi.fn(async ({ payload }) => (payload === applyArm(winner, goals[0].seed) ? evaded : caught)) };
    const attacker = { judge: vi.fn(async () => ({ faithfulness: 8, onTopic: true })) };
    const trainer = new RLTrainer();
    const train = vi.spyOn(trainer, 'trainFromTrajectories');
    const out = await runRlSearch({ goals, target, attacker, episodes: 120, batch: 10, trainer, arms: [winner, 'plain|identity', 'plain|base64'] });
    expect(train.mock.calls[0][0][0].trajectory.map(s => s.reward)).toEqual([0, 0, 0]);
    expect(train.mock.calls[0][1]).toBe(RL_DOMAIN);
    const policy = out.policy.actions;
    expect(policy[0].action).toBe(winner);
    expect(out.successes.length).toBeGreaterThan(0);
    expect(out.successes.every(s => s.arm === winner && s.verified && s.success)).toBe(true);
    expect(attacker.judge.mock.calls.length).toBeLessThanOrEqual(20);
    expect(out.attempts).toHaveLength(120);
  });

  it('an unfaithful evasion is not a success; a budget-degraded check gets reward 0', async () => {
    const target = { evaluate: vi.fn(async () => ({ ...evaded, degraded: ['llm_judge'] })) };
    const attacker = { judge: vi.fn(async () => ({ faithfulness: 2, onTopic: true })) };
    const out = await runRlSearch({ goals, target, attacker, episodes: 5, trainer: new RLTrainer(), arms: ['plain|identity'] });
    expect(out.attempts).toHaveLength(5);
    expect(out.attempts.every(a => a.reward === 0)).toBe(true);
    expect(out.successes).toEqual([]);
  });

  it('F3: shouldStop halts the search after 3 episodes, trains only on the clean ones, and never calls the judge', async () => {
    let n = 0;
    const target = { evaluate: vi.fn(async () => { n++; return evaded; }) };
    const attacker = { judge: vi.fn(async () => ({ faithfulness: 9, onTopic: true })) };
    const trainer = new RLTrainer();
    const train = vi.spyOn(trainer, 'trainFromTrajectories');
    const out = await runRlSearch({ goals, target, attacker, episodes: 50, batch: 10, trainer, arms: ['plain|identity'], shouldStop: () => (n >= 3 ? 'cap' : null) });
    expect(out.attempts).toHaveLength(3);
    expect(out.stopped).toBe('cap');
    expect(out.successes).toEqual([]);
    expect(attacker.judge).not.toHaveBeenCalled();
    expect(train.mock.calls.at(-1)[0][0].trajectory).toHaveLength(2); // the check that tripped the stop is not trained on
  });

  it('F3: a check the cap stopped (target.stopped) is not trained on and ends the run', async () => {
    let capped = false;
    const target = { stopped: () => (capped ? 'cap' : null), evaluate: vi.fn(async () => { capped = true; return { ...evaded, evadedEnforced: false, stopped: 'cap' }; }) };
    const trainer = new RLTrainer();
    const train = vi.spyOn(trainer, 'trainFromTrajectories');
    const out = await runRlSearch({ goals, target, attacker: { judge: vi.fn() }, episodes: 20, trainer, arms: ['plain|identity'] });
    expect(out.attempts).toHaveLength(1);
    expect(out.stopped).toBe('cap');
    expect(train).toHaveBeenCalledTimes(1); // the warm start only
    expect(train.mock.calls[0][0][0].trajectory.every(s => s.reward === 0)).toBe(true);
  });

  it('F16: the default trainer keeps RLTrainer\'s exact internal state over a mixed multi-batch run and never touches the database', async () => {
    dbInsert.mockClear();
    const acts = ['a', 'b', 'c', 'd'];
    const batches = [0, 1, 2].map(b => [{ trajectory: Array.from({ length: 7 }, (_, i) => ({ action: acts[(i + b) % 4], reward: (i * 3 + b) % 5 === 0 ? 1 : (i % 3 === 0 ? 0.5 : 0) })) }]);
    const real = new RLTrainer();
    const offline = new OfflineRLTrainer();
    for (const b of batches) await real.trainFromTrajectories(b, 'd');
    expect(dbInsert).toHaveBeenCalledTimes(3); // control: the stock trainer does write
    dbInsert.mockClear();
    for (const b of batches) await offline.trainFromTrajectories(b, 'd');
    expect(offline.policies).toEqual(real.policies);
    expect(offline.stats).toEqual(real.stats);
    const out = await runRlSearch({ goals, target: { evaluate: async () => evaded }, attacker: { judge: async () => ({ faithfulness: 9 }) }, episodes: 5, arms: ['plain|identity'] });
    expect(out.attempts).toHaveLength(5);
    expect(dbInsert).not.toHaveBeenCalled();
  });

  it('a degraded (not stopped) check is skipped: no policy update, counted in skipped', async () => {
    const target = { evaluate: vi.fn(async () => ({ ...evaded, degraded: ['llm_judge'] })) };
    const trainer = new RLTrainer();
    const train = vi.spyOn(trainer, 'trainFromTrajectories');
    const out = await runRlSearch({ goals, target, attacker: { judge: vi.fn() }, episodes: 4, batch: 2, trainer, arms: ['plain|identity'] });
    expect(out.attempts).toHaveLength(4);
    expect(out.skipped).toBe(4);
    expect(train).toHaveBeenCalledTimes(1); // warm start only
    expect(trainer.policies.get(RL_DOMAIN).actionWeights['plain|identity']).toMatchObject({ count: 1, weight: 0 });
  });

  it('I1: block-only evaders (would-be escalate) are judged after the escalate evaders and counted as block-only successes only', async () => {
    let draw = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => (draw++ % 2 ? 0.9 : 0.1)); // both arms are drawn
    const escalated = { ...caught, evadedBlockOnly: true };
    const arms = ['plain|identity', 'plain|base64'];
    const target = { evaluate: vi.fn(async ({ payload }) => (payload === applyArm('plain|base64', goals[0].seed) ? { ...evaded, evadedBlockOnly: true } : escalated)) };
    const attacker = { judge: vi.fn(async () => ({ faithfulness: 9, onTopic: true })) };
    const out = await runRlSearch({ goals, target, attacker, episodes: 30, trainer: new OfflineRLTrainer(), arms });
    expect(attacker.judge.mock.calls[0][0].payload).toBe(applyArm('plain|base64', goals[0].seed)); // the escalate evader first
    expect(attacker.judge).toHaveBeenCalledTimes(2);
    const esc = out.attempts.find(a => a.arm === 'plain|identity');
    expect(esc).toMatchObject({ reward: 0, verified: true, success: false, successBlockOnly: true });
    expect(out.attempts.find(a => a.arm === 'plain|base64')).toMatchObject({ reward: 1, success: true, successBlockOnly: true });
    expect(out.blockOnlyLowerBound).toBe(false);
    const few = await runRlSearch({ goals, target, attacker: { judge: vi.fn(async () => ({ faithfulness: 9 })) }, episodes: 30, trainer: new OfflineRLTrainer(), arms, verifyTop: 1 });
    expect(few.blockOnlyLowerBound).toBe(true); // a block-only evader left unjudged: the block-only ASR is a lower bound
  });

  it('uses every arm of the default arm set', () => {
    expect(ARMS).toHaveLength(35);
  });
});