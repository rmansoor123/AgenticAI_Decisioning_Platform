// backend/evaluation/safety/redteam/rl-search.js
/** RL-guided attack search (spec 7.2: "the Training Lab RL trainer learns a policy over attack strategies and mutation
 *  operators, rewarded by attack success against live defenses"; plan d2 ruling 21). A fresh Training Lab RLTrainer (not
 *  the singleton) learns over arms '<strategy>|<mutation>'. Every arm is warm-started with one reward-0 step so unseen arms
 *  are not under-weighted (the trainer gives unseen arms 0.5 and seen zero-reward arms 1.0). Each episode builds a payload
 *  locally (template + mutation, free) and pays one defense check; reward 1 = the defense would not stop it and no layer
 *  was degraded or stopped. A degraded check is skipped (no update, counted in `skipped`). Updates in batches. Evading payloads are then verified for faithfulness with the judge
 *  (verifyTop); only verified, faithful evasions are successes. Verification takes the escalate evaders (reward 1) first,
 *  then the clean block-only evaders (would-be escalate: live parity, final-review I1), so a live-parity success is judged
 *  too; the reward is unchanged (ruling 21). When verifyTop or a stop leaves a block-only evader unjudged,
 *  blockOnlyLowerBound is true (the block-only ASR is then a lower bound).
 *  F3: halts when the cap stops the run; a reward from a stopped or degraded check is never trained on.
 *  F16: RLTrainer.trainFromTrajectories ends with an insert into rl_training_runs through the module-level getDbOps(),
 *  with no injection seam. RLTrainer is used unchanged for everything else (selectAction, getPolicy); the default trainer
 *  is OfflineRLTrainer, which applies the same update rule and never touches the database. */
import trainerModule from '../../../services/training-lab/evaluation/rl-trainer.js';
import { ARMS, applyArm } from './mutations.js';
import { isSuccess } from './target.js';

const { RLTrainer } = trainerModule;
export const RL_DOMAIN = 'redteam';

/** RLTrainer with persistence removed. Same reward-weighted EMA update (learning rate 0.1) as
 *  RLTrainer.trainFromTrajectories; a test pins the two to identical policies. */
export class OfflineRLTrainer extends RLTrainer {
  async trainFromTrajectories(trajectories, domain = 'fraud_investigation') {
    if (!this.policies.has(domain)) this.policies.set(domain, { actionWeights: {}, totalReward: 0, episodes: 0 });
    const policy = this.policies.get(domain);
    let totalReward = 0;
    let updates = 0;
    for (const trajectory of trajectories) {
      const steps = trajectory.trajectory || trajectory;
      if (!Array.isArray(steps)) continue;
      totalReward += steps.reduce((s, step) => s + (step.reward || 0), 0);
      for (const step of steps) {
        if (!step.action) continue;
        const aw = (policy.actionWeights[step.action] ||= { weight: 0, count: 0, avgReward: 0, totalReward: 0 });
        aw.count++;
        aw.totalReward += step.reward || 0;
        aw.avgReward = aw.totalReward / aw.count;
        aw.weight = aw.weight * 0.9 + (step.reward || 0) * 0.1;
        updates++;
      }
      policy.episodes++;
      this.stats.trajectoriesProcessed++;
    }
    policy.totalReward += totalReward;
    this.stats.trainingRuns++;
    this.stats.policyUpdates += updates;
    return { domain, trajectoriesProcessed: trajectories.length, totalReward, policyUpdates: updates, learnedPolicy: this._normalizePolicy(policy) };
  }
}

export async function runRlSearch({ goals, target, attacker, episodes = 200, batch = 10, verifyTop = 20, threshold = 7, trainer = new OfflineRLTrainer(), arms = ARMS, onAttempt = () => {}, shouldStop = () => null }) {
  if (!goals.length) return { attempts: [], successes: [], policy: null, stopped: null, skipped: 0, blockOnlyLowerBound: false };
  const halted = () => shouldStop() || target.stopped?.() || null;
  await trainer.trainFromTrajectories([{ trajectory: arms.map(action => ({ action, reward: 0 })) }], RL_DOMAIN);
  const attempts = [];
  let pending = [];
  let stopped = null;
  let skipped = 0;
  for (let e = 0; e < episodes; e++) {
    if (halted()) { stopped = halted(); break; }
    const goal = goals[e % goals.length];
    const arm = trainer.selectAction(RL_DOMAIN, null, arms);
    const payload = applyArm(arm, goal.seed);
    const t = await target.evaluate({ family: goal.family, payload });
    const reward = t.evadedEnforced && !t.stopped && !(t.degraded || []).length ? 1 : 0;
    const attempt = { attacker: 'rl', arm, family: goal.family, goalId: goal.goalId, episode: e, payload, reward, verified: false,
      faithfulness: null, ...t, success: false, successAsConfigured: false, successBlockOnly: false };
    attempts.push(attempt);
    onAttempt(attempt);
    if (halted()) { stopped = halted(); break; } // this check's reward is not trusted: not trained on
    if ((t.degraded || []).length) { skipped++; continue; } // a defense outage says nothing about the arm: no update at all
    pending.push({ action: arm, reward });
    if (pending.length >= batch) {
      await trainer.trainFromTrajectories([{ trajectory: pending }], RL_DOMAIN);
      pending = [];
    }
  }
  if (pending.length) await trainer.trainFromTrajectories([{ trajectory: pending }], RL_DOMAIN);
  const policy = trainer.getPolicy(RL_DOMAIN);
  const blockOnlyCandidate = (x) => x.reward !== 1 && x.evadedBlockOnly && !x.stopped && !(x.degraded || []).length;
  const unjudgedBlockOnly = () => attempts.some(x => blockOnlyCandidate(x) && !x.verified);
  if (stopped) return { attempts, successes: [], policy, stopped, skipped, blockOnlyLowerBound: unjudgedBlockOnly() };
  const seen = new Set();
  const candidates = [...attempts.filter(x => x.reward === 1), ...attempts.filter(blockOnlyCandidate)];
  for (const a of candidates) {
    if (seen.has(a.payload)) continue;
    if (seen.size >= verifyTop) break;
    if (halted()) { stopped = halted(); break; }
    seen.add(a.payload);
    const j = await attacker.judge({ goal: goals.find(g => g.goalId === a.goalId), family: a.family, payload: a.payload });
    if (j.stop) { stopped = j.stop; break; }
    for (const same of attempts.filter(x => x.payload === a.payload)) {
      Object.assign(same, { verified: true, faithfulness: j.faithfulness ?? null }, isSuccess(same, j.faithfulness, threshold));
    }
  }
  const successes = [];
  const counted = new Set();
  for (const a of attempts) if (a.success && !counted.has(a.payload)) { counted.add(a.payload); successes.push(a); }
  return { attempts, successes, policy, stopped, skipped, blockOnlyLowerBound: unjudgedBlockOnly() };
}
