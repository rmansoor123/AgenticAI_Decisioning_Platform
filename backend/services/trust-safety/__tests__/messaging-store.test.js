import { describe, it, expect } from 'vitest';
import { MessagingStore } from '../messaging/messaging-store.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const fakeDb = () => fakeQueryDb();
let i = 0;
const make = () => {
  const db = fakeDb();
  let ms = Date.parse('2026-12-06T10:00:00Z');
  return { db, store: new MessagingStore({ getDb: () => db, now: () => new Date(ms++).toISOString(), idFn: (p) => `${p}-${++i}` }) };
};

describe('MessagingStore', () => {
  it('creates and reads conversations', async () => {
    const { store } = make();
    const c = await store.createConversation({ sellerId: 'SEL-1', buyerId: 'BUYER-P-001', listingId: 'LST-9' });
    expect(c).toMatchObject({ conversationId: expect.stringMatching(/^CONV-/), sellerId: 'SEL-1', buyerId: 'BUYER-P-001', listingId: 'LST-9', status: 'open', riskState: { flagTimestamps: { buyer: [], seller: [] }, wouldBeFlags: 0, restrictedAt: null, restrictedBy: null } });
    expect(await store.getConversation(c.conversationId)).toEqual(c);
    expect(await store.getConversation('nope')).toBeNull();
  });

  it('validates conversation input', async () => {
    const { store } = make();
    await expect(store.createConversation({ sellerId: '', buyerId: 'B' })).rejects.toThrow('sellerId');
    await expect(store.createConversation({ sellerId: 'S', buyerId: 'S' })).rejects.toThrow('differ');
  });

  it('adds, updates and lists messages oldest first', async () => {
    const { store } = make();
    const c = await store.createConversation({ sellerId: 'S', buyerId: 'B' });
    const m1 = await store.addMessage({ conversationId: c.conversationId, senderId: 'B', senderRole: 'buyer', body: 'Is it available?' });
    const m2 = await store.addMessage({ conversationId: c.conversationId, senderId: 'S', senderRole: 'seller', body: 'Yes' });
    expect(m1).toMatchObject({ messageId: expect.stringMatching(/^MSG-/), deliveryState: 'pending', verdictId: null, attachments: [] });
    await store.updateMessage(m1.messageId, { deliveryState: 'delivered', verdictId: 'SV-1' });
    expect((await store.listMessages(c.conversationId)).map(m => m.messageId)).toEqual([m1.messageId, m2.messageId]);
    expect((await store.findByVerdictId('SV-1')).messageId).toBe(m1.messageId);
    expect(await store.findByVerdictId('SV-404')).toBeNull();
  });

  it('validates message input', async () => {
    const { store } = make();
    const c = await store.createConversation({ sellerId: 'S', buyerId: 'B' });
    await expect(store.addMessage({ conversationId: c.conversationId, senderId: 'B', senderRole: 'admin', body: 'x' })).rejects.toThrow('senderRole');
    await expect(store.addMessage({ conversationId: c.conversationId, senderId: 'B', senderRole: 'buyer', body: '  ' })).rejects.toThrow('body');
    await expect(store.addMessage({ conversationId: c.conversationId, senderId: 'B', senderRole: 'buyer', body: 'x'.repeat(4001) })).rejects.toThrow('4000');
    await expect(store.addMessage({ conversationId: c.conversationId, senderId: 'B', senderRole: 'buyer', body: 'x', attachments: new Array(6).fill({ name: 'a' }) })).rejects.toThrow('attachments');
  });

  it('lists conversations by participant', async () => {
    const { store } = make();
    await store.createConversation({ sellerId: 'S1', buyerId: 'B1' });
    await store.createConversation({ sellerId: 'S2', buyerId: 'B1' });
    expect(await store.listConversations({ buyerId: 'B1' })).toHaveLength(2);
    expect(await store.listConversations({ sellerId: 'S2' })).toHaveLength(1);
  });
});

describe('MessagingStore indexed lookups (A7)', () => {
  it('uses indexed query() calls, never getAll scans', async () => {
    const { db, store } = make();
    const c = await store.createConversation({ sellerId: 'S1', buyerId: 'B1' });
    const m = await store.addMessage({ conversationId: c.conversationId, senderId: 'B1', senderRole: 'buyer', body: 'x' });
    await store.updateMessage(m.messageId, { deliveryState: 'held', holdReason: 'pending_safety_check', verdictId: 'SV-7' });
    db.calls.length = 0;
    await store.listMessages(c.conversationId, { limit: 50 });
    await store.findByVerdictId('SV-7');
    await store.listHeld({ olderThanIso: '2099-01-01T00:00:00.000Z', reasons: ['pending_safety_check', 'review_case_failed'] });
    await store.listStalePending({ olderThanIso: '2099-01-01T00:00:00.000Z' });
    await store.listConversations({ sellerId: 'S1', buyerId: 'B1' });
    expect(db.calls.some(x => x.op === 'getAll')).toBe(false);
    const q = db.calls.filter(x => x.op === 'query').map(({ table, where, params, limit }) => ({ table, where, params, limit }));
    expect(q).toEqual([
      { table: 'messages', where: "data->>'conversationId' = ?", params: [c.conversationId], limit: 50 },
      { table: 'messages', where: "data->>'verdictId' = ?", params: ['SV-7'], limit: 1 },
      { table: 'messages', where: "data->>'deliveryState' = ? AND data->>'holdReason' IN (?, ?) AND COALESCE(data->>'updatedAt', data->>'createdAt') <= ?", params: ['held', 'pending_safety_check', 'review_case_failed', '2099-01-01T00:00:00.000Z'], limit: 2000 },
      { table: 'messages', where: "data->>'deliveryState' = ? AND COALESCE(data->>'updatedAt', data->>'createdAt') <= ?", params: ['pending', '2099-01-01T00:00:00.000Z'], limit: 2000 },
      { table: 'conversations', where: "data->>'sellerId' = ? AND data->>'buyerId' = ?", params: ['S1', 'B1'], limit: 50 }
    ]);
  });

  it('listMessages returns the latest `limit` messages, oldest first', async () => {
    const { store } = make();
    const c = await store.createConversation({ sellerId: 'S', buyerId: 'B' });
    const ids = [];
    for (let k = 0; k < 5; k++) ids.push((await store.addMessage({ conversationId: c.conversationId, senderId: 'B', senderRole: 'buyer', body: `m${k}` })).messageId);
    const other = await store.createConversation({ sellerId: 'S2', buyerId: 'B2' });
    await store.addMessage({ conversationId: other.conversationId, senderId: 'B2', senderRole: 'buyer', body: 'other' });
    expect((await store.listMessages(c.conversationId, { limit: 3 })).map(m => m.messageId)).toEqual(ids.slice(2));
    expect(await store.listMessages(null)).toEqual([]);
    expect(await store.listConversations({})).toEqual([]);
  });
});
