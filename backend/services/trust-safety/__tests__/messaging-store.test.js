import { describe, it, expect } from 'vitest';
import { MessagingStore } from '../messaging/messaging-store.js';

function fakeDb() {
  const tables = new Map();
  const t = (name) => { if (!tables.has(name)) tables.set(name, new Map()); return tables.get(name); };
  return {
    tables,
    insert: async (name, _pk, id, data) => { t(name).set(id, { data: structuredClone(data) }); },
    getById: async (name, _pk, id) => t(name).get(id) || null,
    getAll: async (name) => [...t(name).values()]
  };
}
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
    expect(c).toMatchObject({ conversationId: expect.stringMatching(/^CONV-/), sellerId: 'SEL-1', buyerId: 'BUYER-P-001', listingId: 'LST-9', status: 'open', riskState: { flagTimestamps: [], wouldBeFlags: 0, restrictedAt: null } });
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
