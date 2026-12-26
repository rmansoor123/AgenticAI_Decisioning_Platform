// The four places that count a seller's cases leave out cases opened only for a missing check, until a person confirmed them.
import { describe, it, expect, vi, afterAll, beforeAll } from 'vitest';
import express from 'express';

let cases = [];
let id = 'S0';   // a new seller each time: segmentation keeps its answer for a while
let n = 0;
const now = new Date().toISOString();
const seller = { status: 'ACTIVE', createdAt: '2026-12-01T00:00:00Z' };
const tables = {
  cases: () => cases.map(c => ({ data: { ...c, sellerId: id } })),
  profile_updates: () => [{ data: { sellerId: id, createdAt: now } }],
  sellers: () => [{ data: { ...seller, sellerId: id } }],
  transactions: () => Array.from({ length: 20 }, () => ({ data: { sellerId: id, amount: 50, status: 'COMPLETED', createdAt: now } }))
};
const db = { getAll: async (t) => tables[t]?.() ?? [], getById: async () => ({ data: { ...seller, sellerId: id } }), insert: async () => {}, update: async () => {}, query: async () => [] };
vi.mock('../../../shared/common/database.js', async (o) => ({ ...(await o()), db_ops: new Proxy({}, { get: (_, k) => db[k] ?? (async () => null) }) }));
vi.mock('../../../shared/common/database-factory.js', async (o) => ({ ...(await o()), getDbOps: () => db }));
vi.mock('../../../shared/common/redis-client.js', async (o) => ({ ...(await o()), getRedisClient: () => null, isRedisAvailable: () => false }));

let server;
let figures;
beforeAll(async () => {
  const { PolicyEnforcementAgent } = await import('../../../agents/specialized/policy-enforcement-agent.js');
  const { PayoutRiskAgent } = await import('../../../agents/specialized/payout-risk-agent.js');
  const { ProfileMutationAgent } = await import('../../../agents/specialized/profile-mutation-agent.js');
  const segmentation = (await import('../../business/seller-segmentation/index.js')).default;
  const app = express();
  app.use(segmentation);
  server = app.listen(0);
  const tool = async (Agent, name) => (await new Agent().tools.get(name).handler({ sellerId: id })).data;
  figures = async (list) => {
    cases = list;
    id = `S${++n}`;
    const compliance = await tool(PolicyEnforcementAgent, 'check_seller_compliance_score');
    const repeat = await tool(PolicyEnforcementAgent, 'check_repeat_offender');
    const payout = await tool(PayoutRiskAgent, 'get_seller_dispute_status');
    const profile = await tool(ProfileMutationAgent, 'get_dispute_context');
    const segment = (await (await fetch(`http://127.0.0.1:${server.address().port}/sellers/${id}`)).json()).data;
    const bare = JSON.stringify({ compliance, repeat, payout, profile, segment: segment.dimensions }).replaceAll(`"${id}"`, '"S"');
    return JSON.parse(bare);
  };
}, 60000);
afterAll(() => server?.close());

const CASE = (over = {}) => ({ status: 'OPEN', createdAt: now, ...over });
const missing = (over) => CASE({ noFinding: true, ...over });
const real = [CASE(), CASE({ status: 'IN_REVIEW' }), CASE({ status: 'RESOLVED', resolution: 'CONFIRMED_FRAUD' })];

describe('scores over the cases of a seller', () => {
  it('real cases count in all of them', async () => {
    const [none, some] = [await figures([]), await figures(real)];
    for (const k of ['compliance', 'repeat', 'payout', 'profile', 'segment']) expect(some[k], k).not.toEqual(none[k]);
    expect(some.payout).toMatchObject({ openDisputes: 1, totalDisputes: 3 });
  });
  it('cases without a finding change none of them', async () => {
    const before = await figures(real);
    expect(await figures([...real, missing(), missing({ status: 'IN_REVIEW' }), missing({ status: 'RESOLVED', resolution: 'FALSE_POSITIVE' })])).toEqual(before);
  });
  it.each(['CONFIRMED_FRAUD', { label: 'violation' }])('confirmed by a person (%j): counts like any other case', async (resolution) => {
    const as = (o) => figures([CASE({ status: 'RESOLVED', resolution, ...o })]);
    expect(await as({ noFinding: true })).toEqual(await as({}));
  });
});
