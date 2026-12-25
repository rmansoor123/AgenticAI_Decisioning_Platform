// backend/services/kya/__tests__/helpers/k3-world.js — a K2 world with the real K3 services behind the real resolver, on a memory
// counter store. `settled: false`: as after a start, when it is not known whether older events are on their way.
// `ask` is Payments' question for one checkout; the purchase values are raw, as they would arrive.
import { k2World, MERCHANT, OPERATOR, RUN, NOW } from './k2-world.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';
import { createKeyedHasher } from '../../../../agents/core/agent-identity/hashing.js';
import { buildKyaIntelligence } from '../../behaviour/compose.js';
import { createTrustResolver } from '../../trust-resolver.js';
import { RegistryService } from '../../registry.js';
import { credentialIdFor } from '../../ids.js';

export const HASHER = createKeyedHasher('ab'.repeat(32));
export const RAW = Object.freeze({ instrument: `cfp_${'k'.repeat(32)}`, issuerRange: '990001', device: `dvk_${'m'.repeat(24)}`, destination: `adr_${'q'.repeat(32)}`, promo: 'SECRETPROMO20', principal: 'BYR-SECRETPERSON' });
export const purchaseAt = (ms, over = {}) => ({ ts: new Date(ms).toISOString(), instrument: RAW.instrument, issuerRange: RAW.issuerRange, device: RAW.device, destination: RAW.destination, units: 1, resale: false, ...over });

export async function k3World({ store = new MemoryCounterStore(), hasher = HASHER, observer = {}, farms = {}, limits = undefined, settled = true, redis = null, getSafetyRuntime = undefined, ...k2 } = {}) {
  let k3 = null;
  const w = k2World({ observers: [(rows) => k3?.reputation.onVerification(rows)], ...k2 });
  const registry = new RegistryService({ stores: w.stores, hasher: HASHER, publisher: { registry: async () => {}, request: async () => {} }, getAudit: () => null, kybData: {}, pendingCap: null, clock: w.clock });
  k3 = buildKyaIntelligence({
    getDb: w.getDb, services: { stores: w.stores, hasher, registry }, verification: w.verification, clock: w.clock, counterLimits: limits, streamSettled: settled, observerOptions: observer, farmOptions: farms, getSafetyRuntime, log: (m) => w.logs.push(m),
    ...(redis ?? { counterStore: store })
  });
  const runtime = { services: { stores: w.stores, verification: w.verification }, intelligence: k3 };
  const mandateId = await w.addMandate({ cap: 1000000, per: 5000, principalHash: HASHER.hash('principal', RAW.principal) });
  await w.stores.credentials.put({ credentialId: credentialIdFor('m1'), status: 'active', enrolledAt: new Date(NOW - 3600e3).toISOString(), runId: RUN, simulated: true });
  const resolver = createTrustResolver({ getRuntime: () => runtime });
  /** A signed, verified checkout. */
  const make = async (over = {}) => { const c = await w.checkout({ mandateId, ...over }); await w.verification.ingest(c.requestId, { event: c.event }); return { ...c, amountCents: over.amountCents ?? 100 }; };
  const ask = (c, purchase = {}, over = {}) => resolver.resolve({ requestRef: c.requestId, checkoutId: c.checkoutId, amountCents: c.amountCents, runId: RUN, merchantId: MERCHANT, purchase: purchaseAt(w.clock(), purchase), ...over });
  const behaviour = () => w.rows('kya_behaviour');
  return { ...w, observer: k3.observer, reputation: k3.reputation, k3, store, runtime, resolver, registry, mandateId, make, ask, behaviour, OPERATOR };
}
/** A promise and its settlers. */
export function gate() { let open; let fail; const promise = new Promise((a, b) => { open = a; fail = b; }); promise.catch(() => {}); return { promise, open, fail }; }
