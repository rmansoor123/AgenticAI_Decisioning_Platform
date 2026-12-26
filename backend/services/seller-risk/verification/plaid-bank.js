// backend/services/seller-risk/verification/plaid-bank.js — adapter for Plaid: does the stated US bank account belong to the seller
// (seller verification Task 1)? The seller signs in at their bank through a hosted link; then the item is opened, read and removed in
// one call. The access token exists only inside that call. The link token is the reference: with our keys it opens the results, so it is
// confidential in logs and errors.
import { isBlank, isReadable, namesPerson } from '../../../agents/tools/person-name.js';
import { answered, attempt, checkedRequest, failed, isHttps, pending } from './contract.js';
import { canRetry, coded, createCaller } from './http.js';
import { createWebhookCheck } from './plaid-webhook.js';

export const NAME = 'plaid';
const HOST = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };
const LINK_LIFETIME_S = 24 * 60 * 60;
const SAME_OWNER = 85;
const OTHER_OWNER = 70;      // below; between the two nobody can say
const MAX_ITEMS = 5;
const REMOVE_TRIES = 3;
const NOT_REMOVED = 'item_not_removed';
const REFUSALS = {
  INVALID_LINK_TOKEN: 'reference_expired', INVALID_PUBLIC_TOKEN: 'token_expired', ITEM_NOT_FOUND: 'item_gone', INVALID_API_KEYS: 'key_refused',
  NO_AUTH_ACCOUNTS: 'not_supported', PRODUCTS_NOT_SUPPORTED: 'not_supported',
};

const isToken = (v) => typeof v === 'string' && /^[\w-]{4,300}$/.test(v);
const digits = (v) => (typeof v === 'string' || Number.isSafeInteger(v) ? String(v).replace(/[\s-]/g, '') : '');
const unknown = (reason, facts = {}) => ({ outcome: 'unknown', reason, facts });

/** The accounts that carry both stated numbers, or the finding when there is none. */
function findAccounts(ach, stated) {
  if (!Array.isArray(ach)) throw coded('answer_invalid');
  if (ach.length === 0) return { finding: unknown('not_supported') };
  const routing = digits(stated.routingNumber), account = digits(stated.accountNumber);
  const real = ach.filter(a => a?.is_tokenized_account_number === false);
  const sameNumber = real.filter(a => digits(a.account).replace(/^0+/, '') === account.replace(/^0+/, ''));
  const ids = sameNumber.filter(a => digits(a.account) === account && [a.routing, a.wire_routing].some(r => digits(r) === routing)).map(a => a.account_id);
  if (ids.length > 0) return { ids };
  if (sameNumber.length > 0) return { finding: unknown('not_answered', { accountFound: null }) };   // banks have several codes, and pad with zeros
  if (real.length < ach.length) return { finding: unknown('not_supported', { accountFound: null }) };   // the bank gave a substitute number
  return { finding: { outcome: 'contradicted', reason: 'mismatch', facts: { accountFound: false } } };
}

/** The best score of these accounts, null without one. */
function scoreOf(answer, ids) {
  if (!Array.isArray(answer.accounts)) throw coded('answer_invalid');
  const scores = answer.accounts.filter(a => ids.includes(a?.account_id)).map(a => a.legal_name?.score).filter(s => typeof s === 'number' && s >= 0 && s <= 100);
  return scores.length > 0 ? Math.max(...scores) : null;
}

/** One item that fits is enough; a mismatch needs that every one was read and is one. */
function combine(readings) {
  const first = (test) => readings.find(test);
  return first(r => r.outcome === 'confirmed') ?? first(r => r.code) ?? first(r => r.outcome === 'unknown') ?? readings[0];
}

export function createPlaidBank({ clientId, secret, environment, webhookUrl, fetch, now = Date.now, timeoutMs }) {
  if (!Object.hasOwn(HOST, environment ?? '')) throw coded('environment_unknown');
  if (!clientId || !secret) throw coded('key_missing');
  const live = environment === 'production';
  const call = createCaller({ host: HOST[environment], fetch, timeoutMs, refusals: REFUSALS, refusalOf: body => body.error_code });
  const headers = { 'content-type': 'application/json', 'plaid-client-id': clientId, 'plaid-secret': secret };
  const post = (path, body) => call({ method: 'POST', path, headers, body: JSON.stringify(body) });
  const checkWebhook = createWebhookCheck(kid => post('/webhook_verification_key/get', { key_id: kid }));
  const isRef = (v) => isToken(v) && v.startsWith(`link-${environment}-`);

  /** What the link has led to so far. */
  async function readLink(linkToken) {
    const { link_sessions: sessions, expiration } = await post('/link/token/get', { link_token: linkToken });
    if (sessions !== undefined && sessions !== null && !Array.isArray(sessions)) throw coded('answer_invalid');
    const found = (sessions ?? []).flatMap(s => s?.results?.item_add_results ?? []).map(r => r?.public_token).filter(isToken);
    return { tokens: [...new Set(found)], isOver: Date.parse(expiration) <= now() };
  }

  async function open(publicToken) {
    const { access_token: accessToken } = await post('/item/public_token/exchange', { public_token: publicToken });
    if (!isToken(accessToken)) throw coded('answer_invalid');
    return accessToken;
  }

  async function remove(accessToken) {
    for (let i = 0; i < REMOVE_TRIES; i++) {
      const { ok, code } = await attempt(() => post('/item/remove', { access_token: accessToken }));
      if (ok || code === 'item_gone') return true;
    }
    return false;
  }

  /** The holder may be the person or the company: one call for each name, the second only when the first did not settle it. */
  async function readOwner(accessToken, ids, { personName, businessName }) {
    const stated = [personName, businessName].filter(n => !isBlank(n) && namesPerson(n, null));
    if (stated.length === 0) return unknown('not_provided', { accountFound: true });
    const names = stated.filter(n => n.length <= 200 && isReadable(n));
    const scores = [];
    for (const name of names) {
      const score = scoreOf(await post('/identity/match', { access_token: accessToken, user: { legal_name: name.trim() } }), ids);
      if (score !== null && score >= SAME_OWNER) return { outcome: 'confirmed', reason: 'verified', facts: { accountFound: true, ownershipMatch: true, nameScore: Math.floor(score) } };
      scores.push(score);
    }
    if (names.length < stated.length) return unknown('not_supported', { accountFound: true });
    if (scores.includes(null) || Math.max(...scores) >= OTHER_OWNER) return unknown('not_answered', { accountFound: true });
    return { outcome: 'contradicted', reason: 'mismatch', facts: { accountFound: true, ownershipMatch: false, nameScore: Math.floor(Math.max(...scores)) } };
  }

  async function readItem(accessToken, stated) {
    if (!/\d/.test(digits(stated?.routingNumber)) || !/\d/.test(digits(stated?.accountNumber))) return unknown('not_provided');
    try {
      const { ids, finding } = findAccounts((await post('/auth/get', { access_token: accessToken })).numbers?.ach, stated);
      return finding ?? await readOwner(accessToken, ids, stated);
    } catch (error) { return error.code === 'not_supported' ? unknown('not_supported') : { code: error.code ?? 'failed' }; }
  }

  return {
    name: NAME, check: 'bank', live,

    async start(request) {
      const { reference, returnUrl } = checkedRequest(request);
      const answer = await post('/link/token/create', {
        client_name: 'Seller verification', language: 'en', country_codes: ['US'], user: { client_user_id: reference }, products: ['auth', 'identity'], ...(webhookUrl ? { webhook: webhookUrl } : {}),
        hosted_link: { url_lifetime_seconds: LINK_LIFETIME_S, ...(returnUrl ? { completion_redirect_uri: returnUrl } : {}) },
      });
      if (!isRef(answer.link_token) || !isHttps(answer.hosted_link_url, 'plaid.com')) throw coded('answer_invalid');
      const ends = Date.parse(answer.expiration);
      return { providerRef: answer.link_token, url: answer.hosted_link_url, expiresAt: new Date(Number.isFinite(ends) ? ends : now() + LINK_LIFETIME_S * 1000).toISOString() };
    },

    async verifyWebhook({ headers: received, rawBody, now: at = now() }) {
      const checked = await checkWebhook({ headers: received, rawBody, now: at });
      if (checked === null) return null;
      const { webhook_type: type, webhook_code: code, link_token: ref } = checked.body;
      return { providerRef: type === 'LINK' && code === 'SESSION_FINISHED' && isRef(ref) ? ref : null, eventId: checked.hash };   // Plaid gives no id
    },

    /** Can be asked once after the seller has finished: a public token opens its item within 30 minutes, and afterwards the item is gone. */
    async fetchResult(providerRef, stated) {
      if (!isRef(providerRef)) return failed('reference_invalid', { live, retry: false });
      let link;
      try { link = await readLink(providerRef); } catch (error) { return failed(error.code, { live, retry: canRetry(error.code) }); }
      if (link.tokens.length === 0) return link.isOver ? answered('bank', { ...unknown('not_answered'), live }) : pending({ live });

      const readings = [];
      let left = Math.max(0, link.tokens.length - MAX_ITEMS), opened = 0;
      if (left > 0) readings.push(unknown('not_answered'));
      for (const publicToken of link.tokens.slice(0, MAX_ITEMS)) {
        let accessToken;
        try { accessToken = await open(publicToken); } catch (error) { left++; readings.push({ code: error.code ?? 'failed' }); continue; }
        opened++;
        // what one item has confirmed needs no second look, but every item is opened to be removed
        if (!readings.some(r => r.outcome === 'confirmed')) readings.push(await readItem(accessToken, stated));
        if (!await remove(accessToken)) left++;
      }
      const cleanup = left > 0 ? NOT_REMOVED : null, reading = combine(readings);
      return reading.code ? failed(reading.code, { live, retry: opened === 0 && canRetry(reading.code), cleanup }) : answered('bank', { ...reading, live, cleanup });
    },

    /** Plaid has no way to end a link early; it ends by itself. */
    close: async (providerRef) => ({ ok: false, code: isRef(providerRef) ? 'not_supported' : 'reference_invalid' }),

    /** Removes what a failed removal has left, as long as the public token still opens it. */
    forget: (providerRef) => attempt(async () => {
      if (!isRef(providerRef)) throw coded('reference_invalid');
      let problem = null;
      for (const publicToken of (await readLink(providerRef)).tokens) {
        try { if (!await remove(await open(publicToken))) throw coded(NOT_REMOVED); } catch (error) { problem = error; }
      }
      if (problem) throw problem;
    }),
  };
}
