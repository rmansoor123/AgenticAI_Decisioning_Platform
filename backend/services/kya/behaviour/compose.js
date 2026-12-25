// backend/services/kya/behaviour/compose.js — the one composition of the K3 services (plan K3 Task 4), used by boot and by the
// offline replay. Everything that reads a K3 definition or config file hangs below this module, and boot reaches it only through a
// dynamic import: a broken one switches off K3 and nothing else (ruling R14).
import { readFileSync } from 'fs';
import { assertBehaviourConfig } from '../../../agents/core/agent-identity/behaviour-features.js';
import { assertReputationConfig } from '../../../agents/core/agent-identity/reputation.js';
import { KYA_ACTIONS_CONFIG } from '../actions.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { createBehaviourCounters, createRedisBehaviourStore } from './counters.js';
import { createK3Facts } from './facts.js';
import { BehaviourObserver } from './observer.js';
import { ReputationService } from './reputation-service.js';
import { createBehaviourStores } from './stores.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../config/${name}.json`, import.meta.url), 'utf8'));

/** `services`: those of buildKyaServices; `verification`: the running VerificationService, whose executor writes the recommendations.
 *  `counterStore`, `counterLimits`, `observerOptions`: for the replay and tests; live, the counters are in Redis. */
export function buildKyaIntelligence({ getDb, services, verification, getRedis, isRedisAvailable, clock = Date.now, counterStore = null, counterLimits = undefined, observerOptions = {}, log = undefined }) {
  const { reviewFromLevel } = HIJACK_CONFIG;
  const { stores, hasher, registry } = services;
  const config = assertBehaviourConfig(load('kya-behaviour-v1'));
  const { behaviour, campaigns, reputationEvents } = createBehaviourStores(getDb);
  const counters = createBehaviourCounters({ store: counterStore ?? createRedisBehaviourStore({ getRedis, isAvailable: isRedisAvailable }), config, limits: counterLimits, clock });
  const observer = new BehaviourObserver({
    counters, hasher, stores, behaviour, facts: createK3Facts({ getDb, stores, behaviour, clock }), config, actionsConfig: { ...KYA_ACTIONS_CONFIG, reviewFromLevel },
    countersAvailable: () => (counterStore ? true : isRedisAvailable() === true), ...observerOptions
  });
  const reputation = new ReputationService({ getDb, stores, behaviour, events: reputationEvents, registry, executor: verification.executor, config: assertReputationConfig(load('kya-reputation-v1')), reviewFromLevel, clock, ...(log ? { log } : {}) });
  return { observer, reputation, stores: { behaviour, campaigns, reputationEvents } };
}
