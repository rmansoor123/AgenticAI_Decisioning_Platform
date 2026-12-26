// A LOCK of the profile agent writes UNDER_REVIEW over the status of the seller; that the seller was blocked must stay known.
import { it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';

const state = vi.hoisted(() => ({ sellers: new Map(), cases: 0 }));
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: {
  getById: async (t, _k, id) => (t === 'sellers' && state.sellers.has(id) ? { data: structuredClone(state.sellers.get(id)) } : null), getAll: async () => [], count: async () => 0,
  insert: async (t) => { if (t === 'cases') state.cases++; }, update: async (t, _k, id, data) => { if (t === 'sellers') state.sellers.set(id, structuredClone(data)); },
} }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {}, subscribe: () => {} }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: () => {} }));
vi.mock('../../../agents/specialized/profile-mutation-agent.js', () => ({ getProfileMutationAgent: () => ({ reason: async () => ({ result: { recommendation: { action: 'LOCK', reason: 'taken over' }, overallRisk: { score: 90 } } }) }) }));
const { default: router } = await import('../profile-updates/index.js');
vi.spyOn(console, 'log').mockImplementation(() => {});

let server;
beforeAll(() => { const app = express(); app.use(express.json()); app.use(router); server = app.listen(0); });
afterAll(() => server.close());

it('a locked seller keeps the mark of an earlier block, and another one gets none', async () => {
  for (const [row, mark] of [[{ status: 'BLOCKED' }, true], [{ status: 'UNDER_REVIEW', blockedBefore: true }, true], [{ status: 'ACTIVE' }, undefined]]) {
    state.sellers.set('SLR-1', { sellerId: 'SLR-1', phone: '1', ...row });
    const cases = state.cases;
    await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-1', updateType: 'phone' }) });
    for (let i = 0; i < 400 && state.cases === cases; i++) await new Promise(r => setTimeout(r, 5));
    expect(state.sellers.get('SLR-1')).toMatchObject({ status: 'UNDER_REVIEW', phone: '1', lockReason: 'taken over' });
    expect(state.sellers.get('SLR-1').blockedBefore).toBe(mark);
  }
});
