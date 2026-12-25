// backend/evaluation/kya/farm-episode.js — one seed of the farm evaluation (plan K3 Task 7): a commerce plan played through the real ingress,
// verification, Payments and, where asked for, the observer, the farm job and the reputation, over the 48 hours of its virtual time.
// Three replays, named in config/kya-benchmark-v1.json: `k2` without the K3 services; `no_farms` with the observer and the reputation;
// `farms` with the farm job too. Ids of requests differ from replay to replay, the plan's steps do not: `step` joins them.
// The farms are kept tick by tick, as the job stores them: whoever a farm ever named counts, and the first tick that did.
// A seed with one checkout that a part of the path left out has no result: seed_incomplete, with codes as `reasons`. The only
// checkouts that may be missing behind the verification are those in a currency that Payments does not take.
import { toVector } from '../../agents/core/agent-identity/behaviour-features.js';
import { KYA_ACTIONS_CONFIG, baseActionOf, selectKyaActions } from '../../services/kya/actions.js';
import { modelBandFor, scoreFromProbability } from '../../services/kya/model/model-scorer.js';
import { KYA_POLICY_IDS } from '../../services/kya/policies/kya-pack.js';
import { COMMERCE_SPAN_MS } from '../../services/kya/simulator/commerce-world.js';
import { simRunIdFor } from '../../services/kya/simulator/ids.js';
import { planK2Run } from '../../services/kya/simulator/plan-k2.js';
import { HIJACK_CONFIG } from '../../services/kya/hijack.js';
import { labelOf } from './farm-dev.js';
import { scoreVectors } from './kya-onnx.js';
import { replayKyaPlan } from './replay.js';
import { KYA_EVAL_ANCHOR, assertK3Seed } from './seeds.js';
import { targetOf } from './training-export.js';

const ANCHOR_MS = Date.parse(KYA_EVAL_ANCHOR);
const NOT_TAKEN = 'currency_unsupported';
/** Seeds below this belong to no set. */
const SMOKE_BELOW = 1900;
const PURPOSES = Object.freeze(['calibration', 'held_out', 'benchmark']);
const refuse = (code) => { throw Object.assign(new Error(code), { code }); };
/** The seed, when it may be played for `purpose`: `smoke`, or the one set that a seed was reserved for. */
export function assertPlayable(seed, purpose) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 9999) refuse('seeds_invalid');
  if (purpose === 'smoke') return seed < SMOKE_BELOW ? seed : refuse('seed_reserved');
  return PURPOSES.includes(purpose) ? assertK3Seed(seed, purpose) : refuse('purpose_unknown');
}
const incomplete = (reasons) => Object.assign(new Error('seed_incomplete'), { code: 'seed_incomplete', reasons: [...new Set(reasons)].sort() });

/** Follows the active farms from tick to tick; those of one operator that share a member are one farm. */
export function farmFollower() {
  const kept = [];
  return {
    farms: kept,
    add(campaigns, atMs) {
      for (const c of campaigns) {
        if (c.status !== 'ACTIVE') continue;
        const same = kept.filter(k => k.operatorId === c.operatorId && c.members.some(m => k.members.has(m)));
        const farm = same[0] ?? { operatorId: c.operatorId, members: new Set(), families: new Set(), firstFoundMs: atMs, namedAt: new Map() };
        if (!same.length) kept.push(farm);
        for (const other of same.slice(1)) {
          for (const [m, at] of other.namedAt) farm.namedAt.set(m, Math.min(at, farm.namedAt.get(m) ?? Infinity));
          other.families.forEach(x => farm.families.add(x));
          farm.firstFoundMs = Math.min(farm.firstFoundMs, other.firstFoundMs);
          kept.splice(kept.indexOf(other), 1);
        }
        for (const m of c.members) if (!farm.namedAt.has(m)) farm.namedAt.set(m, atMs);
        farm.namedAt.forEach((_at, m) => farm.members.add(m));
        c.families.forEach(x => farm.families.add(x));
      }
    }
  };
}

/** Every verified checkout of a replay, in the plan's order. */
function checkoutsOf(plan, r, { observer }) {
  const reasons = r.payProblems.map(p => `payments_${p}`);
  const stepOf = new Map(r.outcomes.map(o => [o.requestId, o.stepId]));
  const labels = new Map(plan.labels.map(l => [l.stepId, l]));
  const buyerOf = new Map(plan.steps.map(s => [s.stepId, `buyer-${s.mandate}`]));   // for a replay without the observer's keys
  const byCheckout = (rows) => new Map(rows.map(x => [x.checkoutId, x]));
  const [paid, scores, behaviour] = [r.payCheckouts, r.payScores, r.behaviour].map(byCheckout);
  const actions = { ...KYA_ACTIONS_CONFIG, reviewFromLevel: HIJACK_CONFIG.reviewFromLevel };
  const checkouts = r.verifications.filter(v => v.result === 'verified').map((v) => {
    const step = stepOf.get(v.requestId);
    const label = labels.get(step);
    const y = targetOf(label);
    const handoff = r.handoffs.get(step)?.status ?? 'missing';
    const observed = handoff === 'submitted';
    const [pay, score, b] = [paid, scores, behaviour].map(rows => rows.get(v.checkoutId));
    if (!observed && handoff !== NOT_TAKEN) reasons.push(`handoff_${handoff}`);
    if (observed && !score) reasons.push('payments_score_missing');
    if (observed && typeof pay?.issuer?.decision !== 'string') reasons.push('issuer_answer_missing');
    if (observed && observer && !b) reasons.push('behaviour_missing');
    if (b && (b.status !== 'ok' || b.codes.length)) reasons.push('behaviour_incomplete');
    return {
      step, principalKey: b?.principalKey ?? buyerOf.get(step), operatorId: v.operatorId, kind: y === null ? 'base' : label.kind, groupId: label.groupId ?? null, y, ts: v.ts, cents: v.amountCents,
      approved: observed ? pay?.issuer?.decision === 'approved' : null, observed, base: baseActionOf(selectKyaActions(v, { operatorFailures: 0 }, actions)), farm: Boolean(b?.farmId), score: null, band: null, vector: b ? toVector(b.features) : null,
      pay: score ? { value: score.value, band: score.band, bands: score.bands, behaviourRisk: score.agentTrust?.behaviourRisk ?? 0, operatorReputation: score.agentTrust?.operatorReputation ?? 0, weightsVersion: score.agentTrust?.weightsVersion ?? null } : null
    };
  });
  if (!checkouts.length) reasons.push('no_checkouts');
  if (reasons.length) throw incomplete(reasons);
  return checkouts.sort((a, b) => (a.step < b.step ? -1 : 1));
}

/** The operators of the plan that applied: their class, their reputation at the end and what they were charged with. */
async function operatorsOf(plan, r, checkouts) {
  const [rows, actions, events] = await Promise.all([r.stores.operators.listByRun(plan.runId), r.stores.actions.listByRun(plan.runId), r.intelligence ? r.intelligence.stores.reputationEvents.listByRun(plan.runId) : []]);
  const requestOf = new Map(r.requests.map(q => [q.requestId, q.operatorId]));
  const roleOf = new Map();   // through the requests that its agents signed
  const agentOf = new Map(plan.steps.map(s => [s.stepId, s.agent]));
  for (const o of r.outcomes) {
    const agent = plan.world.agents[agentOf.get(o.stepId)];
    const operatorId = requestOf.get(o.requestId);
    const label = agent && operatorId && o.verdict === 'verified' ? plan.world.operators[agent.operator].role : null;
    if (label) roleOf.set(operatorId, label);
  }
  const serves = (operatorId, y) => checkouts.some(c => c.operatorId === operatorId && c.y === y);
  const classOf = (id) => {
    const role = roleOf.get(id);
    if (role === undefined) return null;   // never sent a verified request: it cannot have a reputation
    if (role === 'commerce_benign') return 'benign';
    if (role === 'commerce_malicious') return serves(id, 0) ? 'malicious_farm_and_honest' : 'malicious_farm_only';
    return role === 'sloppy' ? 'sloppy' : role === 'benign' ? 'benign_base' : 'malicious_base';
  };
  return rows.filter(o => classOf(o.operatorId) !== null).map((o) => {
    const charges = {};
    for (const e of events) if (e.operatorId === o.operatorId) charges[e.code] = (charges[e.code] ?? 0) + 1;
    return {
      operatorId: o.operatorId, class: classOf(o.operatorId), state: o.reputation?.state ?? 'unrated', score: o.reputation?.score ?? null, charges,
      recommended: actions.some(a => a.policyId === KYA_POLICY_IDS.RESTRICT && a.subjectId === o.operatorId && a.verificationId === null)
    };
  });
}

/** Plays a seed once per name in `replays` -> { seed, runs: { name: { checkouts, farms, campaigns, operators, notObserved, jobTicks, weightsVersions } } }, and with
 *  `labelled` the behaviour rows of the last replay with an observer as the farm rule reads them. `purpose`: assertPlayable. */
export async function playSeed({ seed, purpose, replays, labelled = false, replay = replayKyaPlan }) {
  assertPlayable(seed, purpose);
  const plan = planK2Run({ runId: simRunIdFor(seed, ANCHOR_MS), seed, minutes: 10, commerce: {} });
  const episode = { seed, runs: {} };
  for (const name of replays) {
    const observer = name !== 'k2';
    const follower = farmFollower();
    const onTick = async ({ atMs, intelligence }) => { if (name === 'farms') follower.add(await intelligence.stores.campaigns.listByRun(plan.runId), atMs); };
    const r = await replay(plan, { anchorMs: ANCHOR_MS, k2: true, payments: true, intelligence: observer, jobs: observer ? { farms: name === 'farms', spanMs: COMMERCE_SPAN_MS, onTick } : null });
    if (r.analyst.failed > 0) throw incomplete(['analyst_review_failed']);
    if (observer && [r.intelligence.farms.status(), r.intelligence.reputation.status()].some(s => s.failed > 0)) throw incomplete(['job_failed']);
    const checkouts = checkoutsOf(plan, r, { observer });
    episode.runs[name] = {
      checkouts, farms: follower.farms, campaigns: name === 'farms' ? (await r.intelligence.stores.campaigns.listByRun(plan.runId)).length : 0, operators: await operatorsOf(plan, r, checkouts),
      notObserved: { foreign_currency: checkouts.filter(c => !c.observed).length }, jobTicks: r.jobTicks ?? 0,
      weightsVersions: [...new Set(checkouts.flatMap(c => (c.pay ? [c.pay.weightsVersion] : [])))].sort()
    };
    if (labelled && observer) episode.labelled = labelOf(plan, r);
  }
  return episode;
}

/** Puts `score` and `band` of the model on every observed checkout of `episodes`; one Python process for all of them. */
export function scoreEpisodes(episodes, meta, { dir, score = scoreVectors } = {}) {
  const rows = episodes.flatMap(e => Object.values(e.runs)).flatMap(run => run.checkouts).filter(c => c.vector !== null);
  const probabilities = score(rows.map((c, id) => ({ id, vector: c.vector })), dir ? { dir } : {});
  rows.forEach((c, id) => { c.score = scoreFromProbability(probabilities.get(id)); c.band = modelBandFor(c.score, meta.bands); });
}
