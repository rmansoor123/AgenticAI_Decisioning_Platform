// backend/gateway/body-limits.js
/**
 * JSON body parsers with route-scoped limits. Images arrive base64-encoded inside JSON:
 * base64 inflates an 8 MiB image to 11,184,812 characters, above the 10 MB global limit.
 * The route-scoped parsers MUST be registered before the global one: body-parser skips a
 * request whose body is already parsed, so a later, larger parser would never apply.
 *   - listing image upload: one image (8 MiB → ~11.2 MB) → 12 MB
 *   - ID verification: selfie + ID document (2 × ~11.2 MB) → 23 MB
 */
import express from 'express';

export const LISTING_IMAGE_LIMIT = '12mb';
export const ID_VERIFICATION_LIMIT = '23mb';
export const DEFAULT_JSON_LIMIT = '10mb';

export function mountJsonParsers(app) {
  app.post('/api/listing/listings/:listingId/images', express.json({ limit: LISTING_IMAGE_LIMIT }));
  app.post('/api/onboarding/id-verification', express.json({ limit: ID_VERIFICATION_LIMIT }));
  app.use(express.json({ limit: DEFAULT_JSON_LIMIT }));
}
