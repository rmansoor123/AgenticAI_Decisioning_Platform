// backend/services/payments/campaigns/counters.js — the payments wiring of the core VelocityCounters (plan P4 ruling 12): the
// domain-neutral ATO RedisCounterStore (imported, never modified; ruling 12) under the payments prefix. Keys:
// `pay:infra:v1:<seed>:<infra key>`, members keyed infrastructure keys, TTL = window + slack. No raw value ever reaches Redis.
import { RedisCounterStore } from '../../ato/campaigns/redis-counter-store.js';
import { VelocityCounters } from '../../../agents/core/payment-risk/velocity-counters.js';
import { CAMPAIGN_CONFIG } from './config.js';

export const COUNTER_PREFIX = 'pay:infra:v1';
export const createRedisCounterStore = ({ getRedis, isAvailable }) => new RedisCounterStore({ getRedis, isAvailable, prefix: COUNTER_PREFIX });
export const createVelocityCounters = ({ store, config = CAMPAIGN_CONFIG }) => new VelocityCounters({ store, config });
