// Hand-made episodes for the tests of the farm evaluation (plan K3 Task 7): what one replay gives, without a replay.
import { KYA_EVAL_ANCHOR } from '../../seeds.js';
import { FARM_KINDS } from '../../../../services/kya/simulator/commerce-world.js';

const HOUR = 3600e3;
export const atHour = (h) => Date.parse(KYA_EVAL_ANCHOR) + h * HOUR;
/** `n` people of one group with one checkout each at hour 10; `over`: fields of a checkout, or i => them. */
export function buys(kind, groupId, n, over = {}) {
  const y = kind === 'base' ? null : Number(FARM_KINDS.includes(kind));
  return Array.from({ length: n }, (_, i) => ({
    principalKey: `${groupId ?? kind}-${i}`, operatorId: 'KOP-A', kind, groupId, y, ts: new Date(atHour(10)).toISOString(), cents: 1000, approved: true, observed: true, base: 'allow', farm: false, score: 0.1, band: 'low',
    pay: { value: 40, band: 'grey', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, behaviourRisk: 0, operatorReputation: 0 }, ...(typeof over === 'function' ? over(i) : over)
  }));
}
export const people = (tag, n, from = 0) => Array.from({ length: n }, (_, i) => `${tag}-${from + i}`);
/** A farm the job found at `hour`. */
export const farm = (members, { hour = 12, operatorId = 'KOP-A' } = {}) => ({ operatorId, members: new Set(members), families: new Set(['testing']), firstFoundMs: atHour(hour), namedAt: new Map(members.map(m => [m, atHour(hour)])) });
export const operator = (over = {}) => ({ operatorId: 'KOP-A', class: 'benign', state: 'rated', score: 100, recommended: false, charges: {}, ...over });
export function runOf(checkouts, { farms = [], operators = [operator()] } = {}) {
  return { checkouts, farms, campaigns: farms.length, operators, notObserved: { foreign_currency: 0 }, jobTicks: 576 };
}
/** One seed with the same run under every replay. */
export const episode = (seed, checkouts, more = {}) => { const run = runOf(checkouts, more); return { seed, runs: { k2: { ...run, farms: [], checkouts: checkouts.map(c => ({ ...c, farm: false })) }, no_farms: run, farms: run } }; };
/** A seed that meets every target: one farm found whole, an office left alone. */
export const goodEpisode = (seed) => episode(seed, [...buys('farm_card_testing', 'g1', 5, i => ({ farm: i > 1, score: 0.9, band: 'grey' })), ...buys('office', 'g2', 6), ...buys('normal', null, 2), ...buys('base', null, 3)], { farms: [farm(people('g1', 5))], operators: [operator({ class: 'malicious_farm_and_honest', score: 60, charges: { rep_farm_active: 1 } })] });
