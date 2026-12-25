// backend/services/kya/farms/__tests__/farm-world.js — the composed K3 services on a memory db, and rows as the observer stores them:
// one group that any farm rule must find (a card-testing group on one device) and one that none may (a household).
import { k3World, HASHER } from '../../__tests__/helpers/k3-world.js';
import { OPERATOR, AGENT, NOW, RUN } from '../../__tests__/helpers/k2-world.js';
import { letterIdFor } from '../../../../agents/core/agent-identity/ids.js';
import { checkoutIdFor } from '../../ids.js';
import { behaviourIdFor } from '../../behaviour/ids.js';

export { OPERATOR, RUN, NOW, HASHER };
export const OTHER_RUN = 'KSIM-3048_20261221T1200';
export const OTHER_OPERATOR = 'KOP-BBBBBBBBBBBBBBBB';
const MIN = 60000;

/** A row of values named by `v`; `key` makes its ids. */
export function rowOf(key, v = {}, { ms = NOW, operatorId = OPERATOR, runId = RUN } = {}) {
  const requestId = letterIdFor('KRQ-', `${runId}:${operatorId}:${key}`);
  const hash = (kind, name) => (name === undefined ? null : HASHER.hash(kind, name));
  return {
    behaviourId: behaviourIdFor(requestId), requestId, checkoutId: checkoutIdFor(requestId), ts: new Date(ms).toISOString(), operatorId, agentId: AGENT, keyRef: 'KKY-AAAAAAAAAAAAAAAA',
    principalKey: hash('principal', v.principal), instrumentKey: hash('instrument', v.instrument ?? `i-${key}`), deviceKey: hash('device', v.device ?? `v-${key}`), destinationKey: hash('destination', v.destination ?? `d-${key}`),
    issuerRangeKey: hash('issuer_range', v.range ?? `r-${key}`), promoKey: null, counterpartyKey: hash('counterparty', v.counterparty ?? `c-${key}`), amountCents: v.cents ?? 4500, units: 1, resale: false, principalNew: false,
    features: null, families: null, operatorReputation: 0, codes: [], featuresVersion: 'kya-behaviour-v1', status: 'ok', model: null, farmId: null,
    decision: { base: 'allow', would: 'allow', raised: false, mode: 'shadow', reasons: [] }, runId, simulated: runId !== null
  };
}
/** 12 cards of one issuer range within 24 minutes, small amounts, every second one declined, 4 principals on one device. */
export const testingRows = (tag, { from = NOW - 40 * MIN, people = 4, at = 0, ...where } = {}) => Array.from({ length: 12 }, (_, i) => ({
  ...rowOf(`${tag}-${at + i}`, { principal: `${tag}-p${i % people}`, instrument: `${tag}-i${at + i}`, device: `${tag}-device`, range: `${tag}-range`, cents: 150 }, { ...where, ms: from + i * 2 * MIN }), declined: i % 2 === 0
}));
/** Four people of one address, device and card who buy ordinary things. */
export const householdRows = (tag, { from = NOW - 40 * MIN, ...where } = {}) => Array.from({ length: 12 }, (_, i) => ({
  ...rowOf(`${tag}-${i}`, { principal: `${tag}-p${i % 4}`, instrument: `${tag}-card`, device: `${tag}-device`, destination: `${tag}-home` }, { ...where, ms: from + i * 2 * MIN }), declined: false
}));
export const principal = (name) => HASHER.hash('principal', name);

/** `farms`: options of the FarmService. `store(rows)` writes them and Payments' answer to each. */
export async function farmWorld({ farms = {}, ...more } = {}) {
  const w = await k3World({ slow: false, farms, ...more });
  const store = async (rows) => {
    for (const { declined, ...row } of rows) {
      await w.k3.stores.behaviour.put(row);
      await w.db.insert('pay_checkouts', 'checkout_id', row.checkoutId, { checkoutId: row.checkoutId, agentRequestRef: row.requestId, runId: row.runId, simulated: row.simulated, ...(declined === null ? {} : { issuer: { decision: declined ? 'declined' : 'approved' } }) });
    }
  };
  const remove = async (rows) => { for (const r of rows) await w.k3.stores.behaviour.delete(r.behaviourId); };
  const writes = () => w.db.calls.filter(c => ['insert', 'update', 'delete'].includes(c.op)).length;
  return { ...w, farms: w.k3.farms, store, remove, writes, campaigns: () => w.rows('kya_campaigns'), reputationEvents: () => w.rows('kya_reputation_events'), riskEvents: () => w.rows('risk_events') };
}
