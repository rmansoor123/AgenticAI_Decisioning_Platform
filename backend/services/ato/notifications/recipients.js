// backend/services/ato/notifications/recipients.js — R7: the sender refuses every recipient outside the synthetic domain.
export const RECIPIENT_DOMAIN = 'example.test';
const RECIPIENT_RE = /^[A-Za-z0-9._+-]{1,64}@example\.test$/i;
export const isAllowedRecipient = (address) => typeof address === 'string' && RECIPIENT_RE.test(address);
