// backend/agents/core/payment-risk/campaign-ids.js — the one campaign id format (plan P4 ruling 13; F5). Digit-free (letters
// A-P), derived from the naming seed's keyed infrastructure key, so an id never carries a pattern, a label or a raw value.
import { createHash } from 'crypto';
import { toLetters } from './hashing.js';

export const CAMPAIGN_ID_PREFIX = 'PCX-';
export const CAMPAIGN_ID_RE = /^PCX-[A-P]{16}$/;
export const campaignIdFor = (seedKey) => `${CAMPAIGN_ID_PREFIX}${toLetters(createHash('sha256').update(`pay-campaign:v1:${String(seedKey)}`).digest('hex')).slice(0, 16).toUpperCase()}`;
