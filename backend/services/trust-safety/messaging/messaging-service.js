// backend/services/trust-safety/messaging/messaging-service.js
/**
 * Buyer↔seller messaging with safety checks (spec §9.1). Each message is
 * persisted pending, checked on the `message` checkpoint with the previous
 * 10 delivered messages as context, then delivered, flagged (delivered with a
 * banner), held (case) or blocked. Flags are tracked per sender role: an
 * effective flag / escalate / block, or a `violation` review label on a held
 * message, counts against the role that sent it. Three in 24 h for either role
 * restrict the conversation (no links/attachments); a seller risk event is
 * raised only when the seller's own messages reached the threshold.
 * Only what a check found counts: not a message still waiting for its check, and not a hold that a
 * fail-closed policy asked for because its check failed. A held message whose late check failed at the
 * local model goes to a human. Restrictions expire when the restricting role drops below the threshold in
 * the trailing 24 h, can be lifted by an admin, and the restricted-conversation
 * pre-filter is skipped while the safety kill switch is on.
 */
import { createHash } from 'crypto';
import { MessagingError } from './errors.js';
import { judgedAction } from '../../../agents/core/safety/verdict-facts.js';

export { MessagingError };

const ENFORCING = new Set(['flag', 'escalate', 'block']);
/** Effective actions that count toward restriction. */
const COUNTED = new Set(['flag', 'escalate', 'block']);
const ROLES = ['buyer', 'seller'];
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

/** Per-role flag timestamps; a legacy array (pre per-role tracking) is treated as seller-role. */
export function flagsByRole(riskState) {
  const raw = riskState?.flagTimestamps;
  if (Array.isArray(raw)) return { buyer: [], seller: [...raw] };
  return { buyer: Array.isArray(raw?.buyer) ? [...raw.buyer] : [], seller: Array.isArray(raw?.seller) ? [...raw.seller] : [] };
}

export class MessagingService {
  constructor({ store, getEngine, eventBus = null, emitRiskEvent = null, createReviewCase = null, rateLimiter = null, enrichUrls = null, getVerdict = null, sampler = null, policyName = null, isKillSwitchOn = () => false, clock = () => Date.now(), lateVerdictRetryMs = 300, sleep = (ms) => new Promise(r => setTimeout(r, ms)) }) {
    this.store = store;
    this.getEngine = getEngine;
    this.eventBus = eventBus;
    this.emitRiskEvent = emitRiskEvent;
    this.createReviewCase = createReviewCase;
    this.rateLimiter = rateLimiter;
    this.enrichUrls = enrichUrls;
    this.getVerdict = getVerdict;
    this.sampler = sampler;
    this.policyName = policyName;
    this.isKillSwitchOn = isKillSwitchOn;
    this.clock = clock;
    this.lateVerdictRetryMs = lateVerdictRetryMs;
    this.sleep = sleep;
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

  _killSwitchOn() {
    try { return this.isKillSwitchOn?.() === true; } catch { return false; }
  }

  _publishConversation(type, conv) {
    this.eventBus?.publish(type, { conversationId: conv.conversationId, status: conv.status });
  }

  startConversation(input) {
    return this.store.createConversation(input);
  }

  /** Counts per role inside the trailing 24 h. */
  _counts(riskState, now = this.clock()) {
    const flags = flagsByRole(riskState);
    return Object.fromEntries(ROLES.map(r => [r, flags[r].filter(t => now - t < DAY_MS).length]));
  }

  /**
   * Lifts an expired restriction: the restricting role (and, so a lift never
   * re-opens a conversation the other party has since pushed over the line,
   * every other role) has < threshold flags in the last 24 h. Caller holds the
   * conversation lock.
   */
  async _expireRestriction(conv) {
    if (!conv || conv.status !== 'restricted') return conv;
    const now = this.clock();
    const counts = this._counts(conv.riskState, now);
    if (ROLES.some(r => counts[r] >= FLAG_RESTRICT_THRESHOLD)) return conv;
    const riskState = { ...conv.riskState, restrictionLiftedAt: new Date(now).toISOString(), liftedBy: 'expiry', liftReason: null };
    const next = await this.store.updateConversation(conv.conversationId, { status: 'open', riskState });
    this._publishConversation('conversation:restriction_lifted', next);
    return next;
  }

  /** Conversation for API reads: applies restriction expiry first. */
  async getConversation(conversationId) {
    const conv = await this.store.getConversation(conversationId);
    if (!conv || conv.status !== 'restricted') return conv;
    return this._withLock(conversationId, async () => this._expireRestriction(await this.store.getConversation(conversationId)));
  }

  /** Admin lift (trust-safety API). */
  async liftRestriction(conversationId, { actor, reason = '' }) {
    if (typeof actor !== 'string' || !actor) throw new MessagingError('invalid_request', 400, 'actor is required');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw new MessagingError('invalid_request', 400, 'reason is required (at most 500 characters)');
    return this._withLock(conversationId, async () => {
      const conv = await this.store.getConversation(conversationId);
      if (!conv) throw new MessagingError('conversation_not_found', 404);
      if (conv.status !== 'restricted') throw new MessagingError('not_restricted', 409, `conversation is ${conv.status}`);
      // A human lift overrides the flags behind the restriction: they no longer count toward a new one.
      const riskState = { ...conv.riskState, flagTimestamps: { buyer: [], seller: [] }, restrictionLiftedAt: new Date(this.clock()).toISOString(), liftedBy: actor, liftReason: reason };
      const next = await this.store.updateConversation(conversationId, { status: 'open', riskState });
      this._publishConversation('conversation:restriction_lifted', next);
      return next;
    });
  }

  async send({ conversationId, senderId, body, attachments = [] }) {
    const conv = await this.getConversation(conversationId);
    if (!conv) throw new MessagingError('conversation_not_found', 404);
    if (conv.status === 'closed') throw new MessagingError('conversation_closed', 409);
    const senderRole = senderId === conv.sellerId ? 'seller' : senderId === conv.buyerId ? 'buyer' : null;
    if (!senderRole) throw new MessagingError('not_a_participant', 403);
    if (typeof body !== 'string' || !body.trim() || body.length > MAX_BODY) throw new MessagingError('invalid_body', 400, `body must be a non-empty string of at most ${MAX_BODY} characters`);
    if (this.rateLimiter && !this.rateLimiter.tryAcquire(senderId)) throw new MessagingError('rate_limited', 429);

    const message = await this.store.addMessage({ conversationId, senderId, senderRole, body, attachments });
    // The restricted pre-filter is an enforcement action: the safety kill switch (everything to shadow) disables it too.
    if (conv.status === 'restricted' && !this._killSwitchOn() && (hasUrl(body) || attachments.length > 0)) {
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
      // The message keeps verdictId and the admin view fetches the verdict by id: store it even when allowed.
      persist: true,
      context: { conversation: history, senderRole, urlFindings, cacheDiscriminator: createHash('sha256').update(JSON.stringify({ history, senderRole, urlFindings })).digest('hex').slice(0, 16) }
    });
    const outcome = this.decide(verdict);
    const saved = await this._finish(conv, message, verdict, outcome);
    if (verdict && !verdict.partial && outcome.state !== 'held') this._sample(conv, message, verdict);
    return saved;
  }

  /** Fire-and-forget: sampling never delays or breaks a send. */
  _sample(conv, message, verdict) {
    if (!this.sampler) return;
    try {
      Promise.resolve(this.sampler.maybeSample({
        kind: 'message', verdict, sellerId: conv.sellerId, entityId: message.messageId, entityType: 'message',
        content: message.body, extra: { conversationId: conv.conversationId, senderId: message.senderId }
      })).catch(err => console.warn('[messaging] review sampling failed:', err.message));
    } catch (err) {
      console.warn('[messaging] review sampling failed:', err.message);
    }
  }

  decide(verdict, { triggeredPolicyId = verdict.triggeredPolicyId } = {}) {
    const results = verdict.policyResults || [];
    // `decided`: only shadow policies are still open, and a slow local model checks them.
    if (verdict.partial && !verdict.decided && results.some(r => ENFORCING.has(r.effectiveMode))) return { state: 'held', holdReason: 'pending_safety_check' };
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
    const pending = outcome.holdReason === 'pending_safety_check';   // the late verdict counts, once
    const counts = Boolean(verdict && !pending && COUNTED.has(judgedAction(verdict)) && !message.flagCounted);
    if (counts) patch.flagCounted = true;

    if (outcome.state === 'held' && outcome.holdReason === 'review' && !(await this._openCase(conv, message, verdict))) {
      patch.holdReason = 'review_case_failed';
    }
    const saved = await this.store.updateMessage(message.messageId, patch);

    if (counts) await this._withLock(conv.conversationId, () => this._trackFlags(conv, saved.senderRole, { counted: true }));
    else if (verdict && !pending) await this._withLock(conv.conversationId, () => this._trackFlags(conv, saved.senderRole, { counted: false, verdict }));
    // Broadcast payloads carry no sender, verdict, hold reason or body (clients refetch through the projection).
    this.eventBus?.publish(`message:${outcome.state}`, { messageId: saved.messageId, conversationId: conv.conversationId, deliveryState: saved.deliveryState });
    return saved;
  }

  /** Records a counted flag for `role` (or a shadow would-be flag) and restricts when either role reaches the threshold. Caller holds the conversation lock. */
  async _trackFlags(conv, role, { counted, verdict = null }) {
    const fresh = await this.store.getConversation(conv.conversationId);
    const risk = { ...fresh.riskState };
    const now = this.clock();
    // Migrating a legacy array on an already-restricted conversation: that episode's seller event predates per-role tracking, so don't emit another.
    if (Array.isArray(risk.flagTimestamps) && fresh.status === 'restricted' && !risk.sellerRiskEventAt) {
      risk.sellerRiskEventAt = risk.restrictedAt || new Date(now).toISOString();
    }
    if (counted) {
      const flags = flagsByRole(risk);
      for (const r of ROLES) flags[r] = flags[r].filter(t => now - t < DAY_MS);
      if (ROLES.includes(role)) flags[role].push(now);
      risk.flagTimestamps = flags;
    } else if (verdict && (verdict.wouldBeAction === 'flag' || (verdict.policyResults || []).some(r => r.wouldBe === 'flag'))) {
      risk.wouldBeFlags = (risk.wouldBeFlags || 0) + 1;
    } else {
      return;
    }
    const n = this._counts(risk, now);
    const sellerOver = n.seller >= FLAG_RESTRICT_THRESHOLD;
    const restrict = fresh.status === 'open' && (sellerOver || n.buyer >= FLAG_RESTRICT_THRESHOLD);
    if (restrict) {
      risk.restrictedAt = new Date(now).toISOString();
      risk.restrictedBy = sellerOver ? 'seller' : 'buyer';
      risk.sellerRiskEventAt = null;
    }
    // One seller risk event per restriction episode, raised only by the seller's own messages (also when a buyer-started restriction is later reached by the seller).
    const emitSeller = sellerOver && (restrict || fresh.status === 'restricted') && !risk.sellerRiskEventAt;
    if (emitSeller) risk.sellerRiskEventAt = new Date(now).toISOString();
    const next = await this.store.updateConversation(fresh.conversationId, { riskState: risk, ...(restrict ? { status: 'restricted' } : {}) });
    if (restrict) this._publishConversation('conversation:restricted', next);
    if (emitSeller) {
      await this.emitRiskEvent?.({ sellerId: fresh.sellerId, domain: 'messaging', eventType: 'CONVERSATION_RESTRICTED', riskScore: 70, metadata: { conversationId: fresh.conversationId, sellerFlags24h: n.seller } });
    }
  }

  /** The stored verdict. The late event can come before the late verdict is written: read once more if it is missing or partial. */
  async _finalVerdict(verdictId) {
    if (!this.getVerdict) return null;
    const read = async () => { try { return await this.getVerdict(verdictId); } catch { return null; } };
    const stored = await read();
    if (stored && !stored.partial) return stored;
    await this.sleep(this.lateVerdictRetryMs);
    return (await read()) ?? stored;
  }

  async onLateVerdict({ verdictId, lateAction, triggeredPolicyId = null, judgedAction: judged = null, lateWouldBeAction = null, unjudged = false }) {
    const found = await this.store.findByVerdictId(verdictId);
    if (!found) return;
    return this._withLock(`msg:${found.messageId}`, async () => {
      const message = await this.store.getMessage(found.messageId);
      if (!message) return;
      if (message.deliveryState !== 'held') {
        // Not held (e.g. shadow policies finishing in the background): the final verdict feeds the sampled review stream.
        if (this.sampler && this.getVerdict) {
          try {
            const final = await this._finalVerdict(verdictId);
            const conv = final ? await this.store.getConversation(message.conversationId) : null;
            if (conv) this._sample(conv, message, final);
          } catch (err) {
            console.warn('[messaging] late verdict sampling skipped:', String(err?.message || err).slice(0, 200));
          }
        }
        return;
      }
      if (message.holdReason !== 'pending_safety_check') return;
      const conv = await this.store.getConversation(message.conversationId);
      const stored = await this._finalVerdict(verdictId);
      const final = stored && !stored.partial ? stored : null;
      const policyId = triggeredPolicyId ?? stored?.triggeredPolicyId ?? null;
      // Without the final verdict only the event tells what was found; the first, partial results do not.
      const late = {
        ...(final || {}), verdictId, action: lateAction, partial: false, triggeredPolicyId: policyId, policyResults: final?.policyResults || [],
        judgedAction: judged ?? (final ? judgedAction({ ...final, action: lateAction }) : lateAction),
        wouldBeAction: lateWouldBeAction ?? final?.wouldBeAction ?? 'allow',
        unjudged: unjudged || final?.unjudged === true
      };
      const outcome = this.decide(late, { triggeredPolicyId: policyId });
      // Its check failed at the local model: a human decides, whatever the fail mode says.
      return this._finish(conv, message, late, late.unjudged && outcome.state === 'delivered' ? { state: 'held', holdReason: 'review' } : outcome);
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
      const saved = await this._finish(conv, message, null, outcome, { resolvedBy });
      // A violation label counts against the sender unless the hold itself was already counted (escalate / late block).
      if (label === 'violation' && !message.flagCounted) {
        await this.store.updateMessage(message.messageId, { flagCounted: true });
        await this._withLock(conv.conversationId, () => this._trackFlags(conv, message.senderRole, { counted: true }));
      }
      return saved;
    });
  }

  /**
   * Re-opens review for holds stranded in pending_safety_check / review_case_failed / check_failed, and for
   * messages stuck `pending` (the engine or history read threw after addMessage): those become held
   * `check_failed` and get a review case. Returns the number of cases opened.
   */
  async sweepStalePending({ olderThanMs = 60_000 } = {}) {
    const cutoff = new Date(this.clock() - olderThanMs).toISOString();
    const reasons = ['pending_safety_check', 'review_case_failed', 'check_failed'];
    const stuck = this.store.listStalePending ? await this.store.listStalePending({ olderThanIso: cutoff }) : [];
    const stale = await this.store.listHeld({ olderThanIso: cutoff, reasons });
    let opened = 0;
    for (const m of [...stuck, ...stale]) {
      await this._withLock(`msg:${m.messageId}`, async () => {
        let message = await this.store.getMessage(m.messageId);
        if (!message) return;
        if (message.deliveryState === 'pending') {
          if (String(message.updatedAt || message.createdAt) > cutoff) return;
          message = await this.store.updateMessage(message.messageId, { deliveryState: 'held', holdReason: 'check_failed' });
          this.eventBus?.publish('message:held', { messageId: message.messageId, conversationId: message.conversationId, deliveryState: message.deliveryState });
        }
        if (message.deliveryState !== 'held' || !reasons.includes(message.holdReason)) return;
        const conv = await this.store.getConversation(message.conversationId);
        let verdict = null;
        if (this.getVerdict && message.verdictId) { try { verdict = await this.getVerdict(message.verdictId); } catch { verdict = null; } }
        verdict ||= { verdictId: message.verdictId, triggeredPolicyId: null, action: 'escalate', policyResults: [], ...(message.flagCounted ? {} : { judgedAction: 'allow' }) };   // the check threw or is lost: no finding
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
