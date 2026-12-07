// backend/services/trust-safety/messaging/api.js
import express from 'express';
import { MessagingError } from './errors.js';
import { BUYER_PERSONAS, SCENARIOS } from './personas.js';
import { isSafetyAdmin } from '../api/admin-auth.js';
import { SenderRateLimiter } from './sender-rate-limiter.js';

const invalid = (msg) => new MessagingError('invalid_request', 400, msg);
const single = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;

const envInt = (name, dflt) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

/** Per-IP sliding-minute limits for the unauthenticated messaging API (0 disables a limit). */
export function createIpLimits({
  conversationsPerMinute = envInt('MESSAGING_IP_CONVERSATIONS_PER_MINUTE', 10),
  sendsPerMinute = envInt('MESSAGING_IP_SENDS_PER_MINUTE', 60),
  clock
} = {}) {
  return {
    create: new SenderRateLimiter({ perMinute: conversationsPerMinute, ...(clock ? { clock } : {}) }),
    send: new SenderRateLimiter({ perMinute: sendsPerMinute, ...(clock ? { clock } : {}) })
  };
}

export function createMessagingRouter({ service, store, ipLimits = createIpLimits() }) {
  const router = express.Router();
  const ipKey = (req) => req.ip || req.socket?.remoteAddress || 'unknown';
  const limitBy = (limiter) => (req, res, next) => {
    if (limiter && !limiter.tryAcquire(ipKey(req))) return res.status(429).json({ success: false, error: 'rate_limited', detail: 'too many requests from this address; try again in a minute' });
    return next();
  };
  const handle = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      if (err instanceof MessagingError) return res.status(err.status).json({ success: false, error: err.code, detail: err.message });
      console.error('[messaging] request failed:', err);
      res.status(500).json({ success: false, error: 'Internal error' });
    }
  };
  const participantConversation = async (req) => {
    const viewerId = req.query.viewerId;
    if (!single(viewerId)) throw invalid('viewerId is required');
    const conv = await service.getConversation(req.params.id);
    if (!conv) throw new MessagingError('conversation_not_found', 404);
    if (viewerId !== conv.sellerId && viewerId !== conv.buyerId) throw new MessagingError('not_a_participant', 403);
    return { conv, viewerId };
  };

  router.get('/personas', (_req, res) => res.json({ success: true, data: BUYER_PERSONAS }));
  router.get('/scenarios', (_req, res) => res.json({ success: true, data: SCENARIOS }));

  router.post('/conversations', limitBy(ipLimits?.create), handle(async (req, res) => {
    const { sellerId, buyerId, listingId = null, transactionId = null } = req.body || {};
    res.status(201).json({ success: true, data: await service.startConversation({ sellerId, buyerId, listingId, transactionId }) });
  }));

  router.get('/conversations', handle(async (req, res) => {
    const { sellerId, buyerId } = req.query;
    if (sellerId === undefined && buyerId === undefined) throw invalid('sellerId or buyerId is required');
    if ((sellerId !== undefined && !single(sellerId)) || (buyerId !== undefined && !single(buyerId))) throw invalid('sellerId and buyerId must each be a single string');
    res.json({ success: true, data: await store.listConversations({ sellerId, buyerId }) });
  }));

  router.get('/conversations/:id', handle(async (req, res) => {
    const { conv } = await participantConversation(req);
    res.json({ success: true, data: conv });
  }));

  router.get('/conversations/:id/messages', handle(async (req, res) => {
    const { conv, viewerId } = await participantConversation(req);
    res.json({ success: true, data: service.viewFor(await store.listMessages(conv.conversationId), viewerId, { includeVerdict: isSafetyAdmin(req) }) });
  }));

  router.post('/conversations/:id/messages', limitBy(ipLimits?.send), handle(async (req, res) => {
    const { senderId, body, attachments = [] } = req.body || {};
    const saved = await service.send({ conversationId: req.params.id, senderId, body, attachments });
    res.status(201).json({ success: true, data: service.projectFor(saved, senderId, { includeVerdict: isSafetyAdmin(req) }) });
  }));

  return router;
}
