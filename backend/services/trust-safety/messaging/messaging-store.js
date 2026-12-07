// backend/services/trust-safety/messaging/messaging-store.js
/**
 * MessagingStore — buyer↔seller conversations and messages (spec §9.1).
 */
import { randomBytes } from 'crypto';

const ROLES = ['buyer', 'seller'];
const MAX_BODY = 4000;
const MAX_ATTACHMENTS = 5;
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const hex = (n) => randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n).toUpperCase();

export class MessagingStore {
  constructor({ getDb, now = () => new Date().toISOString(), idFn = (prefix) => `${prefix}-${hex(prefix === 'CONV' ? 8 : 10)}` }) {
    this.getDb = getDb;
    this.now = now;
    this.idFn = idFn;
  }

  async createConversation({ sellerId, buyerId, listingId = null, transactionId = null }) {
    if (typeof sellerId !== 'string' || !sellerId) throw new Error('sellerId is required');
    if (typeof buyerId !== 'string' || !buyerId) throw new Error('buyerId is required');
    if (sellerId === buyerId) throw new Error('sellerId and buyerId must differ');
    const conversation = {
      conversationId: this.idFn('CONV'), sellerId, buyerId, listingId, transactionId,
      status: 'open', riskState: { flagTimestamps: [], wouldBeFlags: 0, restrictedAt: null }, createdAt: this.now()
    };
    await this.getDb().insert('conversations', 'conversation_id', conversation.conversationId, conversation);
    return conversation;
  }

  async getConversation(id) {
    return data(await this.getDb().getById('conversations', 'conversation_id', id));
  }

  async listConversations({ sellerId, buyerId, limit = 50 } = {}) {
    const rows = await this.getDb().getAll('conversations', 5000, 0);
    return rows.map(data)
      .filter(c => c && (!sellerId || c.sellerId === sellerId) && (!buyerId || c.buyerId === buyerId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, limit);
  }

  async updateConversation(id, patch) {
    const current = await this.getConversation(id);
    if (!current) throw new Error(`Conversation not found: ${id}`);
    const next = { ...current, ...patch, updatedAt: this.now() };
    await this.getDb().insert('conversations', 'conversation_id', id, next);
    return next;
  }

  async addMessage({ conversationId, senderId, senderRole, body, attachments = [] }) {
    if (!ROLES.includes(senderRole)) throw new Error('senderRole must be buyer or seller');
    if (typeof body !== 'string' || !body.trim()) throw new Error('body is required');
    if (body.length > MAX_BODY) throw new Error(`body must be at most ${MAX_BODY} characters`);
    if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) throw new Error(`attachments must be an array of at most ${MAX_ATTACHMENTS}`);
    const message = {
      messageId: this.idFn('MSG'), conversationId, senderId, senderRole, body, attachments,
      deliveryState: 'pending', holdReason: null, verdictId: null, banner: null, senderNotice: null,
      createdAt: this.now(), updatedAt: null
    };
    await this.getDb().insert('messages', 'message_id', message.messageId, message);
    return message;
  }

  async getMessage(id) {
    return data(await this.getDb().getById('messages', 'message_id', id));
  }

  async updateMessage(id, patch) {
    const current = await this.getMessage(id);
    if (!current) throw new Error(`Message not found: ${id}`);
    const next = { ...current, ...patch, updatedAt: this.now() };
    await this.getDb().insert('messages', 'message_id', id, next);
    return next;
  }

  async listMessages(conversationId, { limit = 200 } = {}) {
    const rows = await this.getDb().getAll('messages', 20000, 0);
    return rows.map(data)
      .filter(m => m && m.conversationId === conversationId)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(-limit);
  }

  /** Held messages last updated at or before `olderThanIso` (bounded scan, like listMessages). */
  async listHeld({ olderThanIso = null, reasons = null, limit = 200 } = {}) {
    const rows = await this.getDb().getAll('messages', 20000, 0);
    return rows.map(data)
      .filter(m => m && m.deliveryState === 'held' && (!reasons || reasons.includes(m.holdReason)) && (!olderThanIso || String(m.updatedAt || m.createdAt) <= olderThanIso))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(0, limit);
  }

  async findByVerdictId(verdictId) {
    if (!verdictId) return null;
    const rows = await this.getDb().getAll('messages', 20000, 0);
    return rows.map(data).find(m => m && m.verdictId === verdictId) || null;
  }
}
