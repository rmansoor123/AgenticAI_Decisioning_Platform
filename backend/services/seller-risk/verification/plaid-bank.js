// backend/services/seller-risk/verification/plaid-bank.js — adapter for Plaid: does the stated US bank account belong to the seller
// (seller verification Task 1)? The seller signs in at their bank through a hosted link; then the item is opened, read and removed in
// one call with one deadline. The access token exists only inside that call. The link token is the reference: with our keys it opens the
// results, so it is confidential in logs and errors.
import { isBlank, isReadable, namesPerson } from '../../../agents/tools/person-name.js';
import { usAccountOf } from './bank-number.js';
import { answered, attempt, checkedRequest, failed, isHttps, pending, READ_LIMIT_MS } from './contract.js';
import { canRetry, coded, createCaller } from './http.js';
import { createWebhookCheck } from './plaid-webhook.js';

export const NAME = 'plaid';
const HOST = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };
const LINK_LIFETIME_S = 24 * 60 * 60;
const SAME_OWNER = 85;
const OTHER_OWNER = 70;      // below; between the two nobody can say
const MAX_READ = 5;          // items; every one is opened and removed
const REMOVE_TRIES = 3;
const REMOVE_SHARE = 1 / 3;  // of the deadline, kept for the removal
const NOT_REMOVED = 'item_not_removed';
const REFUSALS = {
  INVALID_LINK_TOKEN: 'reference_expired', INVALID_PUBLIC_TOKEN: 'token_expired', ITEM_NOT_FOUND: 'item_gone', INVALID_API_KEYS: 'key_refused',
  NO_AUTH_ACCOUNTS: 'not_supported', PRODUCTS_NOT_SUPPORTED: 'not_supported',
};

const isToken = (v) => typeof v === 'string' && /^[\w-]{4,300}$/.test(v);
const digits = (v) => (typeof v === 'string' || Number.isSafeInteger(v) ? String(v).replace(/[\s-]/g, '') : '');
const unknown = (reason, facts = {}) => ({ outcome: 'unknown', reason, facts });

/** The accounts that carry both stated numbers, or the finding when there is none. */
function findAccounts(ach, { routing, account }) {
  if (!Array.isArray(ach)) throw coded('answer_invalid');
  if (ach.length === 0) return { finding: unknown('not_supported') };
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

export function createPlaidBank({ clientId, secret, environment, webhookUrl, fetch, now = Date.now, timeoutMs, deadlineMs = READ_LIMIT_MS }) {
  if (!Object.hasOwn(HOST, environment ?? '')) throw coded('environment_unknown');
  if (!clientId || !secret) throw coded('key_missing');
  const live = environment === 'production';
  const call = createCaller({ host: HOST[environment], fetch, timeoutMs, refusals: REFUSALS, refusalOf: body => body.error_code });
  const headers = { 'content-type': 'application/json', 'plaid-client-id': clientId, 'plaid-secret': secret };
  const post = (path, body, until) => call({ method: 'POST', path, headers, body: JSON.stringify(body), until });
  const checkWebhook = createWebhookCheck(kid => post('/webhook_verification_key/get', { key_id: kid }));
  const isRef = (v) => isToken(v) && v.startsWith(`link-${environment}-`);

  /** What the link has led to so far. */
  async function readLink(linkToken, until) {
    const { link_sessions: sessions, expiration } = await post('/link/token/get', { link_token: linkToken }, until);
    if (sessions !== undefined && sessions !== null && !Array.isArray(sessions)) throw coded('answer_invalid');
    const found = (sessions ?? []).flatMap(s => s?.results?.item_add_results ?? []).map(r => r?.public_token).filter(isToken);
    return { tokens: [...new Set(found)], isOver: Date.parse(expiration) <= now() };
  }

  const deadlines = () => { const from = performance.now(); return { readUntil: from + deadlineMs * (1 - REMOVE_SHARE), until: from + deadlineMs }; };

  /** { accessToken } or { code } for each public token. */
  const openAll = (tokens, until) => Promise.all(tokens.map(async (publicToken) => {
    try {
      const { access_token: accessToken } = await post('/item/public_token/exchange', { public_token: publicToken }, until);
      return isToken(accessToken) ? { accessToken } : { code: 'answer_invalid' };
    } catch (error) { return { code: error.code }; }
  }));

  /** Each try gets its part of the time, so that one that hangs leaves some for the next. */
  async function remove(accessToken, until) {
    for (let triesLeft = REMOVE_TRIES; triesLeft > 0; triesLeft--) {
      const at = performance.now();
      const { ok, code } = await attempt(() => post('/item/remove', { access_token: accessToken }, at + (until - at) / triesLeft));
      if (ok || code === 'item_gone') return true;
    }
    return false;
  }
  /** Removes what was opened. Returns how many items may still be at Plaid. */
  async function removeAll(items, until) {
    const gone = await Promise.all(items.map(i => (i.accessToken ? remove(i.accessToken, until) : i.code === 'item_gone')));
    return gone.filter(g => !g).length;
  }

  /** The holder may be the person or the company: one call for each name, the second only when the first did not settle it. */
  async function readOwner(accessToken, ids, { personName, businessName }, until) {
    const stated = [personName, businessName].filter(n => !isBlank(n) && namesPerson(n, null));
    if (stated.length === 0) return unknown('not_provided', { accountFound: true });
    const names = stated.filter(n => n.length <= 200 && isReadable(n));
    const scores = [];
    for (const name of names) {
      const score = scoreOf(await post('/identity/match', { access_token: accessToken, user: { legal_name: name.trim() } }, until), ids);
      if (score !== null && score >= SAME_OWNER) return { outcome: 'confirmed', reason: 'verified', facts: { accountFound: true, ownershipMatch: true, nameScore: Math.floor(score) } };
      scores.push(score);
    }
    if (names.length < stated.length) return unknown('not_supported', { accountFound: true });
    if (scores.includes(null) || Math.max(...scores) >= OTHER_OWNER) return unknown('not_answered', { accountFound: true });
    return { outcome: 'contradicted', reason: 'mismatch', facts: { accountFound: true, ownershipMatch: false, nameScore: Math.floor(Math.max(...scores)) } };
  }

  async function readItem(accessToken, stated, until) {
    const account = usAccountOf(stated);
    if (account === null) return unknown('not_provided');
    try {
      const { ids, finding } = findAccounts((await post('/auth/get', { access_token: accessToken }, until)).numbers?.ach, account);
      return finding ?? await readOwner(accessToken, ids, stated, until);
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
      const { readUntil, until } = deadlines();
      let link;
      try { link = await readLink(providerRef, readUntil); } catch (error) { return failed(error.code, { live, retry: canRetry(error.code) }); }
      if (link.tokens.length === 0) return link.isOver ? answered('bank', { ...unknown('not_answered'), live }) : pending({ live });

      const items = await openAll(link.tokens, readUntil);
      const opened = items.filter(i => i.accessToken), readings = items.filter(i => i.code);
      // one after the other: what one item has confirmed needs no second look, and each look costs money
      for (const { accessToken } of opened.slice(0, MAX_READ)) {
        if (!readings.some(r => r.outcome === 'confirmed')) readings.push(await readItem(accessToken, stated, readUntil));
      }
      if (opened.length > MAX_READ) readings.push(unknown('not_answered'));
      const cleanup = await removeAll(items, until) > 0 ? NOT_REMOVED : null, reading = combine(readings);
      return reading.code ? failed(reading.code, { live, retry: opened.length === 0 && canRetry(reading.code), cleanup }) : answered('bank', { ...reading, live, cleanup });
    },

    /** Plaid has no way to end a link early; it ends by itself. */
    close: async (providerRef) => ({ ok: false, code: isRef(providerRef) ? 'not_supported' : 'reference_invalid' }),

    /** Removes what a failed removal has left, as long as the public token still opens it. */
    forget: (providerRef) => attempt(async () => {
      if (!isRef(providerRef)) throw coded('reference_invalid');
      const { readUntil, until } = deadlines();
      const items = await openAll((await readLink(providerRef, readUntil)).tokens, readUntil);
      if (await removeAll(items, until) > 0) throw coded(items.find(i => i.code && i.code !== 'item_gone')?.code ?? NOT_REMOVED);
    }),
  };
}
