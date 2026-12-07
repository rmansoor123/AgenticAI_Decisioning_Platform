// backend/services/trust-safety/messaging/api.js
import express from 'express';
import { MessagingError } from './errors.js';
import { BUYER_PERSONAS, SCENARIOS } from './personas.js';
import { isSafetyAdmin } from '../api/admin-auth.js';

const invalid = (msg) => new MessagingError('invalid_request', 400, msg);
const single = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;

export function createMessagingRouter({ service, store }) {
  const router = express.Router();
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
    const conv = await store.getConversation(req.params.id);
    if (!conv) throw new MessagingError('conversation_not_found', 404);
    if (viewerId !== conv.sellerId && viewerId !== conv.buyerId) throw new MessagingError('not_a_participant', 403);
    return { conv, viewerId };
  };

  router.get('/personas', (_req, res) => res.json({ success: true, data: BUYER_PERSONAS }));
  router.get('/scenarios', (_req, res) => res.json({ success: true, data: SCENARIOS }));

  router.post('/conversations', handle(async (req, res) => {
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

  router.post('/conversations/:id/messages', handle(async (req, res) => {
    const { senderId, body, attachments = [] } = req.body || {};
    const saved = await service.send({ conversationId: req.params.id, senderId, body, attachments });
    res.status(201).json({ success: true, data: service.projectFor(saved, senderId, { includeVerdict: isSafetyAdmin(req) }) });
  }));

  return router;
}
