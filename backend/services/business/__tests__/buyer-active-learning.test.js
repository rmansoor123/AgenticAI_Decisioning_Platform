// Buyer risk B3b-1, M7: an unsure run about a buyer or a return has its own case and puts none on the seller; every other agent does as before.
// The real event bus, the real manager and the real services; only the agents and the database are replaced.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';

const state = vi.hoisted(() => ({ world: null }));
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: new Proxy({}, { get: (_t, name) => (...a) => state.world.db[name](...a) }) }));
const { getEventBus } = await import('../../../gateway/websocket/event-bus.js');
const { getActiveLearningManager } = await import('../../../agents/core/active-learning.js');
const { getReturnsAbuseAgent } = await import('../../../agents/specialized/returns-abuse-agent.js');
const { getBuyerTrustAgent } = await import('../../../agents/specialized/buyer-trust-agent.js');
const { createWorld } = await import('../../buyer-risk/review/__tests__/helpers/world.js');
const { default: buyerRouter } = await import('../buyer-trust/index.js');
const { default: returnsRouter } = await import('../returns/index.js');

let server, base;
beforeAll(() => {
  const app = express(); app.use(express.json()); app.use('/buyer', buyerRouter); app.use('/returns', returnsRouter);
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
  state.world = createWorld();
  state.world.facts.sqlite.exec('CREATE TABLE sellers (seller_id TEXT PRIMARY KEY, data TEXT, created_at TEXT, updated_at TEXT)');
  state.world.put('sellers', 'seller_id', 'SLR-1', { sellerId: 'SLR-1' });
  getActiveLearningManager().start();
});
afterEach(() => { getActiveLearningManager().stop(); vi.restoreAllMocks(); });
const pause = (ms) => new Promise(r => setTimeout(r, ms));

it.each([['/buyer', getBuyerTrustAgent], ['/returns', getReturnsAbuseAgent]])('%s: confidence 0.4 gives one case, and none of a seller', async (path, agent) => {
  vi.spyOn(agent(), 'reason').mockResolvedValue({ result: { success: true, recommendation: { action: 'REVIEW', confidence: 0.4 }, reasoning: 'unsure' } });
  const heard = [];
  const stop = getEventBus().subscribe('agent:decision:complete', e => heard.push(e.data ?? e));
  await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-1', buyerId: 'BUY-1', orderId: 'O' }) });
  for (let i = 0; i < 200 && !heard.length; i++) await pause(5);
  await pause(30); stop();
  expect(heard[0]).toMatchObject({ confidence: 0.4, sellerId: 'SLR-1' });
  expect(state.world.cases().map(c => [c.checkpoint, c.sellerId])).toEqual([[path === '/buyer' ? 'BUYER_TRUST' : 'RETURNS_REVIEW', null]]);
});
it('another agent, and one that does not say who it is, get their case on the seller as before', async () => {
  for (const agentId of ['PRICING_RISK', undefined]) {
    state.world = createWorld();
    getEventBus().publish('agent:decision:complete', { agentId, sellerId: 'SLR-1', decision: 'APPROVE', confidence: 0.4, riskScore: 30, reasoning: 'unsure' });
    await pause(20);
    expect(state.world.cases()).toEqual([expect.objectContaining({ checkpoint: 'ACTIVE_LEARNING', sellerId: 'SLR-1', status: 'OPEN', decision: 'APPROVE', riskScore: 30, agentId: agentId ?? 'UNKNOWN', activeLearningTrigger: 'lowConfidence', reasoning: '[Active Learning — lowConfidence] unsure' })]);
  }
});
