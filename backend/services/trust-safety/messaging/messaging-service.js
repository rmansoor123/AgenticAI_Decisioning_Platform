// backend/services/trust-safety/messaging/messaging-service.js
/**
 * Buyer↔seller messaging with safety checks (spec §9.1). Each message is
 * persisted pending, checked on the `message` checkpoint with the previous
 * 10 delivered messages as context, then delivered, flagged (delivered with a
 * banner), held (case) or blocked. Three effective flags in 24 h restrict the
 * conversation (no links/attachments) and raise a seller risk event.
 */
import { createHash } from 'crypto';

const ENFORCING = new Set(['flag', 'escalate', 'block']);
const URL_HINT = /\b(?:https?:\/\/|www\.)\S{1,2048}|\b[a-z0-9-]{1,63}\.(?:com|net|org|io|co|ly|me|app|shop|xyz|info|biz)\b/i;
export const FLAG_RESTRICT_THRESHOLD = 3;
const DAY_MS = 86_400_000;

export class MessagingError extends Error {
  constructor(code, status, message = code) {
    super(message);
    this.name = 'MessagingError';
    this.code = code;
    this.status = status;
  }
}

export class MessagingService {
  constructor({ store, getEngine, eventBus = null, emitRiskEvent = null, createReviewCase = null, rateLimiter = null, enrichUrls = null, clock = () => Date.now() }) {
    this.store = store;
    this.getEngine = getEngine;
    this.eventBus = eventBus;
    this.emitRiskEvent = emitRiskEvent;
    this.createReviewCase = createReviewCase;
    this.rateLimiter = rateLimiter;
    this.enrichUrls = enrichUrls;
    this.clock = clock;
  }

  startConversation(input) {
    return this.store.createConversation(input);
  }

  async send({ conversationId, senderId, body, attachments = [] }) {
    const conv = await this.store.getConversation(conversationId);
    if (!conv) throw new MessagingError('conversation_not_found', 404);
    if (conv.status === 'closed') throw new MessagingError('conversation_closed', 409);
    const senderRole = senderId === conv.sellerId ? 'seller' : senderId === conv.buyerId ? 'buyer' : null;
    if (!senderRole) throw new MessagingError('not_a_participant', 403);
    if (this.rateLimiter && !this.rateLimiter.tryAcquire(senderId)) throw new MessagingError('rate_limited', 429);

    const message = await this.store.addMessage({ conversationId, senderId, senderRole, body, attachments });
    if (conv.status === 'restricted' && (URL_HINT.test(body) || attachments.length > 0)) {
      return this._finish(conv, message, null, { state: 'blocked', senderNotice: 'Links and attachments are disabled in this conversation.' });
    }

    const engine = this.getEngine();
    if (!engine) return this._finish(conv, message, null, { state: 'delivered', safety: { degraded: true } });

    const history = (await this.store.listMessages(conversationId))
      .filter(m => m.messageId !== message.messageId && m.deliveryState === 'delivered')
      .slice(-10)
      .filter(m => m && m.senderRole && m.body != null)
      .map(m => ({ role: m.senderRole, body: String(m.body).slice(0, 300) }));
    let urlFindings = null;
    if (this.enrichUrls) {
      try { urlFindings = await this.enrichUrls(body); } catch { urlFindings = null; }
    }
    const verdict = await engine.check({
      checkpoint: 'message', content: body, contentType: 'text', agentId: null,
      context: { conversation: history, senderRole, urlFindings, cacheDiscriminator: createHash('sha256').update(JSON.stringify(history)).digest('hex').slice(0, 16) }
    });
    return this._finish(conv, message, verdict, this.decide(verdict));
  }

  decide(verdict) {
    const results = verdict.policyResults || [];
    if (verdict.partial && results.some(r => ENFORCING.has(r.effectiveMode))) return { state: 'held', holdReason: 'pending_safety_check' };
    const triggered = results.find(r => r.policyId === verdict.triggeredPolicyId);
    const name = triggered?.name || verdict.triggeredPolicyId || 'a safety policy';
    switch (verdict.action) {
      case 'block': return { state: 'blocked', senderNotice: `This message was not delivered: it appears to violate "${name}".` };
      case 'escalate': return { state: 'held', holdReason: 'review' };
      case 'flag': return { state: 'delivered', banner: { policyId: verdict.triggeredPolicyId, text: `Be careful: this message may involve ${triggered?.category?.replace(/_/g, ' ') || 'a policy concern'}. Keep payments and contact on the platform.` } };
      default: return { state: 'delivered' };
    }
  }

  async _finish(conv, message, verdict, outcome) {
    const patch = {
      deliveryState: outcome.state,
      holdReason: outcome.holdReason || null,
      verdictId: verdict?.verdictId || null,
      banner: outcome.banner || null,
      senderNotice: outcome.senderNotice || null
    };
    if (outcome.safety) patch.safety = outcome.safety;
    const saved = await this.store.updateMessage(message.messageId, patch);

    if (verdict) await this._trackFlags(conv, verdict);
    if (outcome.state === 'held' && outcome.holdReason === 'review' && this.createReviewCase) {
      await this.createReviewCase({ kind: 'message', verdict, sellerId: conv.sellerId, entityId: saved.messageId, entityType: 'message', content: saved.body, extra: { conversationId: conv.conversationId, senderId: saved.senderId } });
    }
    this.eventBus?.publish(`message:${outcome.state}`, { conversationId: conv.conversationId, messageId: saved.messageId, senderId: saved.senderId, verdictId: saved.verdictId, holdReason: saved.holdReason });
    return saved;
  }

  async _trackFlags(conv, verdict) {
    const fresh = await this.store.getConversation(conv.conversationId);
    const risk = { ...fresh.riskState };
    const now = this.clock();
    let changed = false;
    if (verdict.action === 'flag') {
      risk.flagTimestamps = [...(risk.flagTimestamps || []).filter(t => now - t < DAY_MS), now];
      changed = true;
    } else if (verdict.wouldBeAction === 'flag' || (verdict.policyResults || []).some(r => r.wouldBe === 'flag')) {
      risk.wouldBeFlags = (risk.wouldBeFlags || 0) + 1;
      changed = true;
    }
    if (!changed) return;
    const restrict = fresh.status === 'open' && (risk.flagTimestamps || []).length >= FLAG_RESTRICT_THRESHOLD;
    if (restrict) risk.restrictedAt = new Date(now).toISOString();
    await this.store.updateConversation(fresh.conversationId, { riskState: risk, ...(restrict ? { status: 'restricted' } : {}) });
    if (restrict) {
      this.eventBus?.publish('conversation:restricted', { conversationId: fresh.conversationId, sellerId: fresh.sellerId, flags24h: risk.flagTimestamps.length });
      await this.emitRiskEvent?.({ sellerId: fresh.sellerId, domain: 'messaging', eventType: 'CONVERSATION_RESTRICTED', riskScore: 70, metadata: { conversationId: fresh.conversationId } });
    }
  }

  async onLateVerdict({ verdictId, lateAction }) {
    const message = await this.store.findByVerdictId(verdictId);
    if (!message || message.deliveryState !== 'held' || message.holdReason !== 'pending_safety_check') return;
    const conv = await this.store.getConversation(message.conversationId);
    const outcome = this.decide({ verdictId, action: lateAction, partial: false, triggeredPolicyId: null, policyResults: [] });
    await this._finish(conv, message, { verdictId, action: lateAction, policyResults: [] }, outcome);
  }

  async onLabel({ entityType, entityId, label }) {
    if (entityType !== 'message' || !entityId) return;
    const message = await this.store.getMessage(entityId);
    if (!message || message.deliveryState !== 'held') return;
    const conv = await this.store.getConversation(message.conversationId);
    if (label === 'benign') await this._finish(conv, message, null, { state: 'delivered' });
    if (label === 'violation') await this._finish(conv, message, null, { state: 'blocked', senderNotice: 'This message was not delivered after review.' });
  }

  attach(eventBus) {
    eventBus.subscribe('safety:verdict:late', (event) => {
      const data = event?.data ?? event;
      if (data?.checkpoint && data.checkpoint !== 'message') return;
      this.onLateVerdict(data).catch(err => console.warn('[messaging] late verdict handling failed:', err.message));
    });
    eventBus.subscribe('safety:label:recorded', (event) => {
      this.onLabel(event?.data ?? event).catch(err => console.warn('[messaging] label handling failed:', err.message));
    });
  }

  viewFor(messages, viewerId) {
    return messages.filter(m => m.senderId === viewerId || m.deliveryState === 'delivered');
  }
}
