// backend/services/kya/behaviour/compose.js — the one composition of the K3 services (plan K3 Task 4), used by boot and by the
// offline replay. Everything that reads a K3 definition or config file hangs below this module, and boot reaches it only through a
// dynamic import: a broken one switches off K3 and nothing else (ruling R14).
import { readFileSync } from 'fs';
import { assertBehaviourConfig } from '../../../agents/core/agent-identity/behaviour-features.js';
import { farmConfigOf } from '../../../agents/core/agent-identity/farm-detect.js';
import { assertReputationConfig } from '../../../agents/core/agent-identity/reputation.js';
import { KYA_ACTIONS_CONFIG } from '../actions.js';
import { Neo4jKyaGraph } from '../farms/graph.js';
import { createFarmRiskEvents } from '../farms/risk-events.js';
import { FarmService, OPERATOR_ROWS } from '../farms/service.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { modelPolicyMode } from '../model/decision.js';
import { openKyaModel } from '../model/model-scorer.js';
import { createBehaviourCounters, createRedisBehaviourStore } from './counters.js';
import { createK3Facts } from './facts.js';
import { BehaviourObserver } from './observer.js';
import { ReputationService } from './reputation-service.js';
import { createBehaviourStores } from './stores.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../config/${name}.json`, import.meta.url), 'utf8'));

/** `services`: those of buildKyaServices; `verification`: the running VerificationService, whose executor writes the recommendations.
 *  `getNeo4jDriver`: null without a graph, for `graphReason`. `counterStore`, `counterLimits`, `streamSettled`, `observerOptions`, `farmOptions`: for the
 *  replay and tests; live, the counters are in Redis. `env`: where the model is served; without it, or without a placed model, no row has a score.
 *  `getSafetyRuntime`: holds the mode of TS-KYA-MODEL, read per checkout. `modelOptions`: another model folder or fetch, for tests. */
export function buildKyaIntelligence({ getDb, services, verification, getRedis, isRedisAvailable, getNeo4jDriver = null, graphReason = undefined, clock = Date.now, counterStore = null, counterLimits = undefined, streamSettled = false, observerOptions = {}, farmOptions = {}, env = {}, getSafetyRuntime = () => null, modelOptions = {}, log = undefined }) {
  const { reviewFromLevel } = HIJACK_CONFIG;
  const { stores, hasher, registry } = services;
  const config = assertBehaviourConfig(load('kya-behaviour-v2'));
  const { behaviour, campaigns, reputationEvents } = createBehaviourStores(getDb);
  const counters = createBehaviourCounters({ store: counterStore ?? createRedisBehaviourStore({ getRedis, isAvailable: isRedisAvailable }), config, limits: counterLimits, clock, settled: streamSettled });
  const reputation = new ReputationService({ getDb, stores, behaviour, events: reputationEvents, registry, executor: verification.executor, config: assertReputationConfig(load('kya-reputation-v1')), reviewFromLevel, clock, ...(log ? { log } : {}) });
  // `maxMembers` of the file is for reading a farm; the job needs everyone, to know them again (ruling S29). A read has no more people than rows.
  const farms = new FarmService({
    getDb, behaviour, campaigns, reputation, riskEvents: createFarmRiskEvents({ getDb, clock }), config: farmConfigOf({ ...load('kya-farm-v2'), maxMembers: OPERATOR_ROWS }, config), keyId: hasher.keyId,
    graph: getNeo4jDriver ? new Neo4jKyaGraph({ getDriver: getNeo4jDriver }) : null, graphReason, clock, ...(log ? { log } : {}), ...farmOptions
  });
  const model = openKyaModel({ env, config, ...modelOptions });
  const policyMode = () => { try { return modelPolicyMode(getSafetyRuntime()); } catch { return 'shadow'; } };
  const observer = new BehaviourObserver({
    counters, hasher, stores, behaviour, facts: createK3Facts({ getDb, stores, behaviour, clock }), config, actionsConfig: { ...KYA_ACTIONS_CONFIG, reviewFromLevel }, farmIndex: farms, scorer: model.scorer, policyMode, clock,
    countersAvailable: () => (counterStore ? true : isRedisAvailable() === true), ...observerOptions
  });
  return { observer, reputation, farms, model, stores: { behaviour, campaigns, reputationEvents } };
}
