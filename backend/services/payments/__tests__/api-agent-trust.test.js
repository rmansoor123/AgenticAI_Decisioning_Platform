// plan K2 Task 8a: an agent checkout shows why its score was raised, codes and numbers only; every other checkout answers as before.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsRiskRouter } from '../api.js';
import { CHECKOUT_TOPIC } from '../constants.js';
import { checkoutEvent, TEST_KEY } from './helpers/events.js';

const NOW = Date.parse('2026-12-10T12:30:00.000Z');
const REF = 'KRQ-ABCDEFGHIJKLMNOP';
const AGENT = 'CHK-ABCDEFGHIJKLMNOP';
const PLAIN = 'CHK-TEST-000001';
const TRUST = { version: 'kya-verify-v1', result: 'invalid', mandateCheck: 'out_of_scope', headroom: null, operatorStanding: 'active', hijackLevel: 0, codes: ['over_per_purchase_cap'] };
/** The keys of a row as they were before K2, in order. */
const KEYS = ['checkoutId', 'ts', 'merchantId', 'buyer', 'accountAgeDays', 'card', 'amount', 'currency', 'itemCount', 'resaleClass', 'channel', 'billingCountry', 'shippingCountry', 'shipping', 'ipCountry', 'networkType', 'score', 'issuer', 'runId', 'simulated', 'actions', 'agent'];
const SCORE_KEYS = ['value', 'band', 'factors', 'floors', 'weightsVersion', 'inputsUnavailable'];
let server; let read;

beforeAll(async () => {
  const db = fakeQueryDb();
  const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, log: () => {}, clock: () => NOW, getAgentTrust: async () => TRUST });
  await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ checkoutId: PLAIN }));
  await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-TEST-000002', checkoutId: AGENT, agentRequestRef: REF }));
  const app = express();
  app.use('/p', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => null, adminRead: requireSafetyAdminRead({ getToken: () => 't' }), now: () => NOW }));
  server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const { data } = await fetch(`http://127.0.0.1:${server.address().port}/p/checkouts?hours=24`, { headers: { 'x-safety-admin-token': 't' } }).then(r => r.json());
  read = (id) => data.checkouts.find(c => c.checkoutId === id);
});
afterAll(() => server?.close());

describe('/checkouts and the agent trust result', () => {
  it('a checkout without a reference has exactly the keys it had', () => {
    expect(Object.keys(read(PLAIN))).toEqual(KEYS);
    expect(Object.keys(read(PLAIN).score)).toEqual(SCORE_KEYS);
    expect(JSON.stringify(read(PLAIN))).not.toMatch(/agentTrust|agentRequestRef|kya_/);
  });
  it('an agent checkout gains one field, last: result, level, standing, codes, and the score before the raise', () => {
    const c = read(AGENT);
    expect(Object.keys(c)).toEqual([...KEYS, 'agentTrust']);
    expect(c.agentTrust).toEqual({ result: 'invalid', hijackLevel: 0, operatorStanding: 'active', codes: ['over_per_purchase_cap'], baseValue: expect.any(Number), baseBand: expect.stringMatching(/^(low|grey|high|critical)$/) });
    expect(Object.keys(c.score)).toEqual(SCORE_KEYS);
    expect(c.score.value).toBeGreaterThan(c.agentTrust.baseValue);
    expect(JSON.stringify(c)).not.toContain(REF);
  });
});
