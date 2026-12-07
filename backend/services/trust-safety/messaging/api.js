// backend/services/trust-safety/messaging/api.js
import express from 'express';
import { MessagingError } from './messaging-service.js';
import { BUYER_PERSONAS, SCENARIOS } from './personas.js';

export function createMessagingRouter({ service, store }) {
  const router = express.Router();
  const handle = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      if (err instanceof MessagingError) return res.status(err.status).json({ success: false, error: err.code });
      if (typeof err?.message === 'string' && /required|must|differ/.test(err.message)) return res.status(400).json({ success: false, error: err.message.slice(0, 200) });
      console.error('[messaging] request failed:', err);
      res.status(500).json({ success: false, error: 'Internal error' });
    }
  };

  router.get('/personas', (_req, res) => res.json({ success: true, data: BUYER_PERSONAS }));
  router.get('/scenarios', (_req, res) => res.json({ success: true, data: SCENARIOS }));

  router.post('/conversations', handle(async (req, res) => {
    const { sellerId, buyerId, listingId = null, transactionId = null } = req.body || {};
    res.status(201).json({ success: true, data: await service.startConversation({ sellerId, buyerId, listingId, transactionId }) });
  }));

  router.get('/conversations', handle(async (req, res) => {
    const sellerId = typeof req.query.sellerId === 'string' ? req.query.sellerId : undefined;
    const buyerId = typeof req.query.buyerId === 'string' ? req.query.buyerId : undefined;
    res.json({ success: true, data: await store.listConversations({ sellerId, buyerId }) });
  }));

  router.get('/conversations/:id', handle(async (req, res) => {
    const conv = await store.getConversation(req.params.id);
    if (!conv) return res.status(404).json({ success: false, error: 'conversation_not_found' });
    res.json({ success: true, data: conv });
  }));

  router.get('/conversations/:id/messages', handle(async (req, res) => {
    const viewerId = req.query.viewerId;
    if (typeof viewerId !== 'string' || !viewerId) return res.status(400).json({ success: false, error: 'viewerId is required' });
    const conv = await store.getConversation(req.params.id);
    if (!conv) return res.status(404).json({ success: false, error: 'conversation_not_found' });
    if (viewerId !== conv.sellerId && viewerId !== conv.buyerId) return res.status(403).json({ success: false, error: 'not_a_participant' });
    res.json({ success: true, data: service.viewFor(await store.listMessages(conv.conversationId), viewerId) });
  }));

  router.post('/conversations/:id/messages', handle(async (req, res) => {
    const { senderId, body, attachments = [] } = req.body || {};
    res.status(201).json({ success: true, data: await service.send({ conversationId: req.params.id, senderId, body, attachments }) });
  }));

  return router;
}
