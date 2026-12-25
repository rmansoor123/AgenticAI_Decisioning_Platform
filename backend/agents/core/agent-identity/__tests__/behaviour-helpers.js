// backend/agents/core/agent-identity/__tests__/behaviour-helpers.js — hand-made behaviour rows with real keyed hashes (test key).
import { readFileSync } from 'fs';
import { createKeyedHasher } from '../hashing.js';
import { assertBehaviourConfig } from '../behaviour-features.js';
import { farmConfigOf } from '../farm-detect.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../../../../services/kya/config/${name}.json`, import.meta.url), 'utf8'));
export const rawConfig = load;
export const BEHAVIOUR = assertBehaviourConfig(load('kya-behaviour-v1'));
export const FARM = farmConfigOf(load('kya-farm-v1'), load('kya-behaviour-v1'));
export const NOW = '2026-12-24T12:00:00.000Z';
export const minutesBefore = (m, from = NOW) => new Date(Date.parse(from) - m * 60000).toISOString();

const hasher = createKeyedHasher('ab'.repeat(32));
const FIELDS = { principal: 'principalKey', instrument: 'instrumentKey', device: 'deviceKey', destination: 'destinationKey', range: 'issuerRangeKey', promo: 'promoKey', counterparty: 'counterpartyKey' };
export const keyOf = (kind, name) => hasher.hash(kind === 'range' ? 'issuer_range' : kind, name);
/** Rows of one scenario: `make(i)` names the values, everything unnamed is null. One row a minute, the last one at `endMin`. */
export function rowsOf(tag, n, make, { operator = 'KOP-A', runId = null, endMin = 1, stepMin = 1 } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const v = make(i);
    const row = {
      behaviourId: `KBV-${tag}-${i}`, checkoutId: `KCO-${tag}-${i}`, ts: minutesBefore(v.min ?? endMin + (n - 1 - i) * stepMin),
      operatorId: operator, agentId: v.agent ?? `KAG-${operator}`, amountCents: v.cents ?? 4500, resale: v.resale === true,
      principalNew: v.isNew === true, declined: v.declined ?? null, runId, simulated: runId !== null
    };
    for (const [kind, field] of Object.entries(FIELDS)) row[field] = v[kind] === undefined ? null : keyOf(kind, v[kind]);
    return row;
  });
}
export const principalsOf = (...names) => names.map(n => keyOf('principal', n)).sort();
/** A repeatable shuffle. */
export const shuffled = (xs, seed = 7) => {
  const out = [...xs];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) % 2147483648; const j = s % (i + 1); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
};
