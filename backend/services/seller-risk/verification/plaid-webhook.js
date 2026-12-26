// backend/services/seller-risk/verification/plaid-webhook.js — the signature of a Plaid webhook (seller verification Task 1): a JWT of
// ES256 whose key is asked for by its id. All that can be refused without a key is refused first, and few keys are asked for, because
// anybody can send invented ids. "Could not be checked now" is an error and not null: the provider should send it again.
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { bytesOf, isFresh, parseObject } from './contract.js';
import { coded } from './http.js';

const FRESH_MS = 60 * 60 * 1000;
const STALE_MS = 24 * FRESH_MS;       // a known key serves this long when a new look fails
const REFUSED_MS = 10 * 60 * 1000;
const MAX_ASKED = 4;                  // per minute, for all ids together
const MAX_TOKEN = 8192;

const decode = (part) => parseObject(Buffer.from(part, 'base64url'));

/** @returns {{ kid, signed, signature, claims } | null} */
function readToken(token) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  const [head, payload, signature] = token.split('.');
  const header = decode(head), claims = decode(payload);
  if (header?.alg !== 'ES256' || claims === null || typeof header.kid !== 'string' || !/^[\w-]{1,100}$/.test(header.kid)) return null;
  return { kid: header.kid, signed: Buffer.from(`${head}.${payload}`), signature: Buffer.from(signature, 'base64url'), claims };
}

/** The key of Plaid's answer, null when it is not one that can be used. */
function readKey(jwk, kid) {
  if (jwk?.kid !== kid || jwk.alg !== 'ES256' || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || jwk.use !== 'sig') return null;
  const expiredAt = jwk.expired_at ?? null;
  if (expiredAt !== null && !Number.isFinite(expiredAt)) return null;
  try { return { key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' }), endsAt: expiredAt === null ? Infinity : expiredAt * 1000 }; } catch { return null; }
}

const unavailable = () => { throw coded('key_unavailable'); };

/** @param {(kid: string) => Promise<object>} ask gives { key } or rejects with a code */
function createKeyStore(ask) {
  const known = new Map();     // kid -> { found: { key, endsAt } | null, at }
  const running = new Map();
  let asked = [];

  async function look(kid, now) {
    asked = asked.filter(t => now - t < 60_000);
    if (asked.length >= MAX_ASKED) unavailable();
    asked.push(now);
    const found = await ask(kid).then(answer => readKey(answer.key, kid) ?? unavailable(), (error) => {
      if (error.code === 'request_refused' || error.code === 'not_found') return null;   // Plaid does not know this id
      return unavailable();
    });
    for (const [id, entry] of known) if (now - entry.at > (entry.found ? STALE_MS : REFUSED_MS)) known.delete(id);
    known.set(kid, { found, at: now });
    return found;
  }

  return async function keyOf(kid, now) {
    const entry = known.get(kid);
    if (entry && now - entry.at < (entry.found ? FRESH_MS : REFUSED_MS)) return entry.found;
    if (!running.has(kid)) running.set(kid, look(kid, now).finally(() => running.delete(kid)));
    try { return await running.get(kid); } catch (error) {
      if (entry?.found && now - entry.at < STALE_MS) return entry.found;
      throw error;
    }
  };
}

/** @returns {(input: { headers: object, rawBody: Buffer|string, now: number }) => Promise<{ body: object, hash: string } | null>} */
export function createWebhookCheck(ask) {
  const keyOf = createKeyStore(ask);
  return async function check({ headers, rawBody, now }) {
    const bytes = bytesOf(rawBody), token = readToken(headers?.['plaid-verification']);
    if (bytes === null || token === null || !isFresh(token.claims.iat, now)) return null;
    const hash = createHash('sha256').update(bytes).digest();
    const stated = token.claims.request_body_sha256;
    if (typeof stated !== 'string' || !/^[0-9a-f]{64}$/i.test(stated) || !timingSafeEqual(Buffer.from(stated, 'hex'), hash)) return null;
    const found = await keyOf(token.kid, now);
    if (found === null || found.endsAt <= now) return null;
    if (!verify('sha256', token.signed, { key: found.key, dsaEncoding: 'ieee-p1363' }, token.signature)) return null;
    const body = parseObject(bytes);
    return body === null ? null : { body, hash: hash.toString('hex') };
  };
}
