// backend/services/seller-risk/verification/stripe-identity.js — adapter for Stripe Identity, document and selfie (seller verification
// Task 1). Stripe says that the document is real and belongs to the person before the camera; whether it is the person who was stated
// it does not compare, so that is done here. Nothing about the seller is sent, and no name leaves this file.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { namesPerson } from '../../../agents/tools/person-name.js';
import { answered, attempt, bytesOf, checkedRequest, failed, isFresh, isHttps, parseObject, pending } from './contract.js';
import { canRetry, coded, createCaller } from './http.js';
import { samePersonName } from './names.js';

export const NAME = 'stripe-identity';
const HOST = 'https://api.stripe.com';
const API_VERSION = '2026-12-16.endive';
const SESSIONS = '/v1/identity/verification_sessions';
const LINK_LIFETIME_MS = 48 * 60 * 60 * 1000;
const isRef = (v) => typeof v === 'string' && /^vs_\w{8,120}$/.test(v);

/** Findings against the seller, but only once the session is closed: until then they may try again. */
const NOT_VERIFIED = ['document_unverified_other', 'document_expired', 'selfie_face_mismatch', 'selfie_manipulated', 'selfie_unverified_other', 'id_number_mismatch'];
/** Never a finding, like every code that is not named here. */
const NOT_SUPPORTED = ['under_supported_age', 'country_not_supported', 'document_type_not_supported', 'document_type_not_allowed', 'selfie_document_missing_photo'];

function ofVerified(session, stated) {
  const { first_name: firstName, last_name: lastName } = session.verified_outputs ?? {};
  // redacted, or not sent: the document was good, but nobody can say whose it is
  if (!firstName && !lastName) return { outcome: 'unknown', reason: 'unavailable', facts: { documentVerified: true, nameMatch: null } };
  const personName = stated?.personName;
  const nameMatch = samePersonName(personName, { firstName, lastName });
  const facts = { documentVerified: true, nameMatch };
  if (nameMatch === true) return { outcome: 'confirmed', reason: 'verified', facts };
  // the name of the company in the field for the person is not another person
  if (!namesPerson(personName, stated?.businessName)) return { outcome: 'unknown', reason: 'not_provided', facts: { ...facts, nameMatch: null } };
  return nameMatch === false ? { outcome: 'contradicted', reason: 'mismatch', facts } : { outcome: 'unknown', reason: 'not_supported', facts };
}

/** The finding of a session, null while the seller can still act. */
function findingOf(session, stated) {
  const { status, last_error: error } = session;
  if (status === 'verified') return ofVerified(session, stated);
  if (status === 'processing') return null;
  if (status !== 'requires_input' && status !== 'canceled') throw coded('answer_invalid');
  if (!error) return status === 'canceled' ? { outcome: 'unknown', reason: 'not_answered' } : null;
  if (NOT_VERIFIED.includes(error.code)) return status === 'canceled' ? { outcome: 'contradicted', reason: 'not_verified', facts: { documentVerified: false } } : null;
  return { outcome: 'unknown', reason: NOT_SUPPORTED.includes(error.code) ? 'not_supported' : 'not_answered' };
}

/** t and the v1 signatures of the header; null when it is not one. v0 is only for tests at Stripe and never counts. */
function readSignature(header) {
  if (typeof header !== 'string' || header.length > 4096) return null;
  const parts = header.split(',').map(p => p.trim().split('='));
  const times = parts.filter(([k]) => k === 't').map(([, v]) => v);
  const signatures = parts.filter(([k, v]) => k === 'v1' && /^[0-9a-f]{64}$/.test(v)).map(([, v]) => v);
  return times.length === 1 && /^\d{1,12}$/.test(times[0]) && signatures.length > 0 ? { t: times[0], signatures } : null;
}

export function createStripeIdentity({ secretKey, webhookSecret, fetch, now = Date.now, timeoutMs }) {
  const mode = /^(?:sk|rk)_(live|test)_/.exec(secretKey)?.[1];
  if (!mode) throw coded('key_invalid');
  const live = mode === 'live';
  const call = createCaller({ host: HOST, fetch, timeoutMs });
  const headers = { authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`, 'stripe-version': API_VERSION };
  const post = (path, form, more = {}) => call({ method: 'POST', path, headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded', ...more }, body: new URLSearchParams(form).toString() });
  const act = (providerRef, action) => attempt(async () => {
    if (!isRef(providerRef)) throw coded('reference_invalid');
    await post(`${SESSIONS}/${providerRef}/${action}`, {});
  });

  return {
    name: NAME, check: 'identity', live,

    async start(request) {
      const { reference, returnUrl } = checkedRequest(request);
      const session = await post(SESSIONS, {
        type: 'document', client_reference_id: reference, ...(returnUrl ? { return_url: returnUrl } : {}),
        'options[document][require_matching_selfie]': 'true', 'options[document][require_live_capture]': 'true',
      }, { 'idempotency-key': `seller-verify-${reference}` });   // asked again after a lost answer, Stripe gives the same session
      if (!isRef(session.id) || session.client_reference_id !== reference || session.livemode !== live || !isHttps(session.url, 'stripe.com')) throw coded('answer_invalid');
      return { providerRef: session.id, url: session.url, expiresAt: new Date(now() + LINK_LIFETIME_MS).toISOString() };
    },

    async verifyWebhook({ headers: received, rawBody, now: at = now() }) {
      const body = bytesOf(rawBody), signature = readSignature(received?.['stripe-signature']);
      if (!webhookSecret || body === null || signature === null || !isFresh(Number(signature.t), at)) return null;
      const expected = createHmac('sha256', webhookSecret).update(`${signature.t}.`).update(body).digest();
      if (!signature.signatures.some(s => timingSafeEqual(Buffer.from(s, 'hex'), expected))) return null;
      const event = parseObject(body);
      if (typeof event?.id !== 'string' || !/^\w{1,120}$/.test(event.id)) return null;
      const ref = String(event.type).startsWith('identity.verification_session.') ? event.data?.object?.id : null;
      return { providerRef: isRef(ref) ? ref : null, eventId: event.id };
    },

    async fetchResult(providerRef, stated) {
      if (!isRef(providerRef)) return failed('reference_invalid', { live, retry: false });
      try {
        const session = await call({ method: 'GET', path: `${SESSIONS}/${providerRef}?expand[]=verified_outputs`, headers });
        if (session.id !== providerRef) throw coded('answer_invalid');
        const isLive = live && session.livemode === true;
        const finding = findingOf(session, stated);
        return finding === null ? pending({ live: isLive }) : answered('identity', { ...finding, live: isLive });
      } catch (error) { return failed(error.code, { live, retry: canRetry(error.code) }); }
    },

    /** Not possible while Stripe is still checking or after it has verified. */
    close: (providerRef) => act(providerRef, 'cancel'),
    /** Asks for the deletion of pictures and data; Stripe takes up to 7 days. */
    forget: (providerRef) => act(providerRef, 'redact'),
  };
}
