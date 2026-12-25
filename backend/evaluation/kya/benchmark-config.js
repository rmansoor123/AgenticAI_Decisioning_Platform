// backend/evaluation/kya/benchmark-config.js — config/kya-benchmark-v1.json, read once and checked against the code it speaks of
// (plan K3 Task 7): the seeds of seeds.js, the interval of the live farm job, the four free configurations.
import { readFileSync } from 'fs';
import { isDeepStrictEqual } from 'util';
import { deepFreeze } from '../../agents/core/agent-identity/behaviour-features.js';
import { TICK_EVERY_MS } from '../../services/kya/farms/service.js';
import { FARM_KINDS } from '../../services/kya/simulator/commerce-world.js';
import { KYA_CALIBRATION_SEEDS, KYA_K3_BENCHMARK_SEEDS, KYA_K3_HELD_OUT_SEEDS } from './seeds.js';

export const KYA_BENCHMARK_FILE = new URL('./config/kya-benchmark-v1.json', import.meta.url);
export const CONFIGURATIONS = Object.freeze(['rules', 'rules_farms', 'rules_model', 'all']);
const isShare = (v) => Number.isFinite(v) && v >= 0 && v <= 1;

export function checkBenchmarkConfig(c) {
  const need = (ok, detail) => { if (!ok) throw Object.assign(new Error('benchmark_config_invalid'), { code: 'benchmark_config_invalid', detail }); };
  need(c?.version === 'kya-benchmark-v1', 'version');
  need(isDeepStrictEqual(c.seeds, { calibration: [...KYA_CALIBRATION_SEEDS], heldOut: [...KYA_K3_HELD_OUT_SEEDS], benchmark: [...KYA_K3_BENCHMARK_SEEDS] }), 'seeds');
  need(c.tickMinutes * 60000 === TICK_EVERY_MS, 'tick_minutes');
  need(isDeepStrictEqual(Object.keys(c.configurations), [...CONFIGURATIONS]) && Object.values(c.configurations).every(x => ['k2', 'no_farms', 'farms'].includes(x.replay) && x.farm === (x.replay === 'farms') && typeof x.model === 'boolean'), 'configurations');
  need(Object.values(c.targets).every(isShare) && Number.isSafeInteger(c.bootstrap.samples) && c.bootstrap.samples >= 100 && typeof c.bootstrap.key === 'string', 'targets');
  need([c.confirmation.impostorFails, c.confirmation.ownerFails, c.band.from, c.band.lookalikesMax, c.band.honestMax, c.paymentsWeights.honestMax, c.paymentsWeights.minGain].every(isShare), 'shares');
  need(c.confirmation.ownCardKinds.every(k => FARM_KINDS.includes(k)), 'own_card_kinds');
  return deepFreeze(c);
}
export const KYA_BENCHMARK = checkBenchmarkConfig(JSON.parse(readFileSync(KYA_BENCHMARK_FILE, 'utf8')));
