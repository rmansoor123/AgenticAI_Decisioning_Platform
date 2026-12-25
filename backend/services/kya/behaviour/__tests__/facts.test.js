// plan K3 Task 4: what the observer knows of an operator besides the counts.
import { describe, it, expect, vi } from 'vitest';
import { createK3Facts, reputationRisk, FACTS_TTL_MS } from '../facts.js';
import { createBehaviourStores } from '../stores.js';
import { behaviourIdFor } from '../ids.js';
import { createKyaStores } from '../../stores.js';
import { newRequestId, checkoutIdFor } from '../../ids.js';
import { OPERATOR, RUN, NOW } from '../../__tests__/helpers/k2-world.js';
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';

const iso = (ms) => new Date(ms).toISOString();
async function world(options = {}) {
  let now = NOW; const db = fakeQueryDb(); const getDb = () => db;
  const { behaviour } = createBehaviourStores(getDb);
  const facts = createK3Facts({ getDb, stores: createKyaStores({ getDb }), behaviour, clock: () => now, ...options });
  const add = async (decision, { ageMs = 1000, runId = RUN, checkout = {} } = {}) => {
    const requestId = newRequestId(); const checkoutId = checkoutIdFor(requestId);
    await behaviour.put({ behaviourId: behaviourIdFor(requestId), requestId, checkoutId, ts: iso(NOW - ageMs), operatorId: OPERATOR, runId, simulated: runId !== null });
    await db.insert('pay_checkouts', 'checkout_id', checkout.checkoutId ?? checkoutId, { checkoutId, agentRequestRef: requestId, issuer: decision ? { decision } : null, ...checkout });
  };
  const of = () => facts.of({ operatorId: OPERATOR, runId: RUN, ts: iso(now) });
  return { db, add, of, advance: (ms) => { now += ms; } };
}

describe('the facts of an operator', () => {
  it('count the issuer\'s answers to its checkouts of 24 h, of its own run', async () => {
    const w = await world();
    for (const d of ['approved', 'approved', 'declined', null]) await w.add(d);
    await w.add('declined', { ageMs: 25 * 3600e3 }); await w.add('declined', { runId: null });
    await w.add('declined', { checkout: { checkoutId: 'CHK-ELSEWHERE' } });   // the reference on a checkout it was not made for
    expect(await w.of()).toEqual({ answered: 3, declined: 1, operatorReputation: 0, failed: null });
  });
  it('are kept for a minute and read once by concurrent checkouts; the table of Payments is only read', async () => {
    const w = await world(); await w.add('declined');
    const reads = vi.spyOn(w.db, 'query'); const insert = vi.spyOn(w.db, 'insert');
    const payReads = () => reads.mock.calls.filter(([t]) => t === 'pay_checkouts').length;
    await Promise.all([w.of(), w.of(), w.of()]);
    const once = payReads();
    await w.add('declined');
    expect((await w.of()).declined).toBe(1);
    expect(payReads()).toBe(once);
    w.advance(FACTS_TTL_MS);
    expect((await w.of()).declined).toBe(2);
    expect(insert.mock.calls.filter(([t]) => t === 'pay_checkouts')).toHaveLength(1);   // the one of this test
  });
  it('look at no more than the newest rows', async () => {
    const w = await world({ maxRows: 3 });
    for (let i = 0; i < 6; i++) await w.add('declined');
    expect((await w.of()).answered).toBe(3);
  });
  it('a failed read gives a code and no numbers, and is not kept', async () => {
    const w = await world(); await w.add('approved'); const query = w.db.query.bind(w.db);
    w.db.query = async () => { throw Object.assign(new Error('SECRET'), { code: 'ECONNREFUSED' }); };
    expect(await w.of()).toEqual({ answered: null, declined: null, operatorReputation: null, failed: 'ECONNREFUSED' });
    w.db.query = query;
    expect(await w.of()).toMatchObject({ answered: 1, failed: null });
  });
  it('the reputation as a risk: 0 for unrated', () => {
    expect([{ state: 'rated', score: 100 }, { state: 'rated', score: 0 }, { state: 'rated', score: 87.5 }, { state: 'unrated', score: null }, null, undefined].map(reputationRisk)).toEqual([0, 1, 0.125, 0, 0, 0]);
  });
});
