// backend/services/trust-safety/messaging/messaging-service.js
/**
 * Buyer↔seller messaging with safety checks (spec §9.1). Each message is
 * persisted pending, checked on the `message` checkpoint with the previous
 * 10 delivered messages as context, then delivered, flagged (delivered with a
 * banner), held (case) or blocked. Three effective flags in 24 h restrict the
 * conversation (no links/attachments) and raise a seller risk event.
 */
import { createHash } from 'crypto';
import { MessagingError } from './errors.js';

export { MessagingError };

const ENFORCING = new Set(['flag', 'escalate', 'block']);
const URL_SCHEME = /\b(?:https?:\/\/|www\.)\S{1,2048}/i;
// Bare domains, case-insensitive. Sentence-boundary typos ("Thanks.Me too", "sure.Info attached") are
// excluded: Capitalised-then-lowercase TLD, short alphabetic label, and no path/port/query following.
const URL_BARE = /\b([a-zA-Z0-9-]{1,63})\.(com|net|org|io|co|ly|me|app|shop|xyz|info|biz)\b([/:?#]?)/gi;
const bareDomain = (text) => {
  for (const m of text.matchAll(URL_BARE)) {
    const [, label, tld, follow] = m;
    const sentenceBoundary = /^[A-Z][a-z]+$/.test(tld) && /^[A-Za-z]{1,12}$/.test(label) && !follow;
    if (!sentenceBoundary) return true;
  }
  return false;
};
const URL_IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const hasUrl = (text) => URL_SCHEME.test(text) || bareDomain(text) || URL_IPV4.test(text);
const MAX_BODY = 4000;
export const FLAG_RESTRICT_THRESHOLD = 3;
const DAY_MS = 86_400_000;

export class MessagingService {
  constructor({ store, getEngine, eventBus = null, emitRiskEvent = null, createReviewCase = null, rateLimiter = null, enrichUrls = null, getVerdict = null, policyName = null, clock = () => Date.now() }) {
    this.store = store;
    this.getEngine = getEngine;
    this.eventBus = eventBus;
    this.emitRiskEvent = emitRiskEvent;
    this.createReviewCase = createReviewCase;
    this.rateLimiter = rateLimiter;
    this.enrichUrls = enrichUrls;
    this.getVerdict = getVerdict;
    this.policyName = policyName;
    this.clock = clock;
    // In-process serialisation only. Multi-instance deployments need a DB compare-and-set on riskState / deliveryState.
    this._locks = new Map();
  }

  _withLock(key, fn) {
    const prev = this._locks.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this._locks.set(key, tail);
    tail.then(() => { if (this._locks.get(key) === tail) this._locks.delete(key); });
    return run;
  }

  _nameOf(policyId, fallback = null) {
    let n = null;
    try { n = this.policyName?.(policyId) || null; } catch { n = null; }
    return n || fallback || policyId || 'a safety policy';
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
    if (typeof body !== 'string' || !body.trim() || body.length > MAX_BODY) throw new MessagingError('invalid_body', 400, `body must be a non-empty string of at most ${MAX_BODY} characters`);
    if (this.rateLimiter && !this.rateLimiter.tryAcquire(senderId)) throw new MessagingError('rate_limited', 429);

    const message = await this.store.addMessage({ conversationId, senderId, senderRole, body, attachments });
    if (conv.status === 'restricted' && (hasUrl(body) || attachments.length > 0)) {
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
      context: { conversation: history, senderRole, urlFindings, cacheDiscriminator: createHash('sha256').update(JSON.stringify({ history, senderRole, urlFindings })).digest('hex').slice(0, 16) }
    });
    return this._finish(conv, message, verdict, this.decide(verdict));
  }

  decide(verdict, { triggeredPolicyId = verdict.triggeredPolicyId } = {}) {
    const results = verdict.policyResults || [];
    if (verdict.partial && results.some(r => ENFORCING.has(r.effectiveMode))) return { state: 'held', holdReason: 'pending_safety_check' };
    const triggered = results.find(r => r.policyId === triggeredPolicyId);
    const name = this._nameOf(triggeredPolicyId, triggered?.name);
    switch (verdict.action) {
      case 'block': return { state: 'blocked', senderNotice: `This message was not delivered: it appears to violate "${name}".` };
      case 'escalate': return { state: 'held', holdReason: 'review' };
      case 'flag': return { state: 'delivered', banner: { policyId: triggeredPolicyId, text: `Be careful: this message may involve ${triggered?.category?.replace(/_/g, ' ') || 'a policy concern'}. Keep payments and contact on the platform.` } };
      default: return { state: 'delivered' };
    }
  }

  async _openCase(conv, message, verdict) {
    if (!this.createReviewCase) return true;
    try {
      await this.createReviewCase({ kind: 'message', verdict, sellerId: conv.sellerId, entityId: message.messageId, entityType: 'message', content: message.body, extra: { conversationId: conv.conversationId, senderId: message.senderId } });
      return true;
    } catch (err) {
      console.warn('[messaging] review case creation failed:', err.message);
      return false;
    }
  }

  async _finish(conv, message, verdict, outcome, { resolvedBy = null } = {}) {
    const patch = {
      deliveryState: outcome.state,
      holdReason: outcome.holdReason || null,
      verdictId: verdict?.verdictId ?? message.verdictId ?? null,
      banner: outcome.banner || null,
      senderNotice: outcome.senderNotice || null
    };
    if (outcome.safety) patch.safety = outcome.safety;
    if (resolvedBy) patch.resolvedBy = resolvedBy;

    if (outcome.state === 'held' && outcome.holdReason === 'review' && !(await this._openCase(conv, message, verdict))) {
      patch.holdReason = 'review_case_failed';
    }
    const saved = await this.store.updateMessage(message.messageId, patch);

    if (verdict) await this._withLock(conv.conversationId, () => this._trackFlags(conv, verdict));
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

  async onLateVerdict({ verdictId, lateAction, triggeredPolicyId = null }) {
    const found = await this.store.findByVerdictId(verdictId);
    if (!found) return;
    return this._withLock(`msg:${found.messageId}`, async () => {
      const message = await this.store.getMessage(found.messageId);
      if (!message || message.deliveryState !== 'held' || message.holdReason !== 'pending_safety_check') return;
      const conv = await this.store.getConversation(message.conversationId);
      let stored = null;
      if (this.getVerdict) { try { stored = await this.getVerdict(verdictId); } catch { stored = null; } }
      const policyId = triggeredPolicyId ?? stored?.triggeredPolicyId ?? null;
      const late = { ...(stored || {}), verdictId, action: lateAction, partial: false, triggeredPolicyId: policyId, policyResults: stored?.policyResults || [] };
      return this._finish(conv, message, late, this.decide(late, { triggeredPolicyId: policyId }));
    });
  }

  async onLabel({ entityType, entityId, label }) {
    if (entityType !== 'message' || !entityId) return;
    if (label !== 'benign' && label !== 'violation') return;
    return this._withLock(`msg:${entityId}`, async () => {
      const message = await this.store.getMessage(entityId);
      if (!message || message.deliveryState !== 'held') return;
      const conv = await this.store.getConversation(message.conversationId);
      const resolvedBy = { source: 'review_label', label, at: new Date(this.clock()).toISOString() };
      const outcome = label === 'benign'
        ? { state: 'delivered' }
        : { state: 'blocked', senderNotice: 'This message was not delivered after review.' };
      return this._finish(conv, message, null, outcome, { resolvedBy });
    });
  }

  /** Re-opens review for holds stranded in pending_safety_check / review_case_failed. Returns the number of cases opened. */
  async sweepStalePending({ olderThanMs = 60_000 } = {}) {
    const cutoff = new Date(this.clock() - olderThanMs).toISOString();
    const stale = (await this.store.listHeld({ olderThanIso: cutoff, reasons: ['pending_safety_check', 'review_case_failed'] }));
    let opened = 0;
    for (const m of stale) {
      await this._withLock(`msg:${m.messageId}`, async () => {
        const message = await this.store.getMessage(m.messageId);
        if (!message || message.deliveryState !== 'held' || !['pending_safety_check', 'review_case_failed'].includes(message.holdReason)) return;
        const conv = await this.store.getConversation(message.conversationId);
        let verdict = null;
        if (this.getVerdict && message.verdictId) { try { verdict = await this.getVerdict(message.verdictId); } catch { verdict = null; } }
        verdict ||= { verdictId: message.verdictId, triggeredPolicyId: null, action: 'escalate', policyResults: [] };
        if (await this._openCase(conv, message, verdict)) {
          await this.store.updateMessage(message.messageId, { holdReason: 'review' });
          opened++;
        }
      });
    }
    return opened;
  }

  attach(eventBus, { sweepIntervalMs = 60_000 } = {}) {
    eventBus.subscribe('safety:verdict:late', (event) => {
      const data = event?.data ?? event;
      if (data?.checkpoint && data.checkpoint !== 'message') return;
      this.onLateVerdict(data).catch(err => console.warn('[messaging] late verdict handling failed:', err.message));
    });
    eventBus.subscribe('safety:label:recorded', (event) => {
      this.onLabel(event?.data ?? event).catch(err => console.warn('[messaging] label handling failed:', err.message));
    });
    const timer = sweepIntervalMs > 0
      ? setInterval(() => this.sweepStalePending().catch(err => console.warn('[messaging] sweep failed:', err.message)), sweepIntervalMs)
      : null;
    timer?.unref?.();
    return { stop: () => { if (timer) clearInterval(timer); } };
  }

  /** Per-viewer projection. Recipients see only delivered public fields; senders also see their own state. verdictId only with includeVerdict (admin). */
  projectFor(message, viewerId, { includeVerdict = false } = {}) {
    const base = { messageId: message.messageId, conversationId: message.conversationId, senderRole: message.senderRole, body: message.body, attachments: message.attachments || [], createdAt: message.createdAt, banner: message.banner || null };
    if (message.senderId !== viewerId) return message.deliveryState === 'delivered' ? base : null;
    const out = { ...base, deliveryState: message.deliveryState, senderNotice: message.senderNotice || null, holdReason: message.holdReason ? (message.holdReason === 'review' ? 'review' : 'checking') : null };
    if (includeVerdict) out.verdictId = message.verdictId ?? null;
    return out;
  }

  viewFor(messages, viewerId, opts = {}) {
    return messages.map(m => this.projectFor(m, viewerId, opts)).filter(Boolean);
  }
}
