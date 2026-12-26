import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createPlaidBank } from '../../plaid-bank.js';
import { fakeFetch, NOW } from './fake-fetch.js';

export const KID = 'invented-key-1';
export const tokenOf = (live) => `link-${live ? 'production' : 'sandbox'}-invented-0001`;
export const REF = tokenOf(true);
export const PUBLIC_TOKEN = 'public-invented-0001', ACCESS_TOKEN = 'access-invented-0001';
export const CLIENT_ID = 'invented-client', SECRET = 'invented-plaid-secret';
export const STATED = Object.freeze({ personName: 'Ann Invented', businessName: 'Invented Crates Ltd', routingNumber: '110000000', accountNumber: '1111222233' });
export const START = 'POST /link/token/create', LINK = 'POST /link/token/get', EXCHANGE = 'POST /item/public_token/exchange', AUTH = 'POST /auth/get', MATCH = 'POST /identity/match', REMOVE = 'POST /item/remove', KEY = 'POST /webhook_verification_key/get';

export const ach = (over = {}) => ({ account_id: 'acc-1', account: STATED.accountNumber, routing: STATED.routingNumber, wire_routing: '220000000', is_tokenized_account_number: false, ...over });
export const auth = (...list) => ({ accounts: list.map(a => ({ account_id: a.account_id })), numbers: { ach: list } });
export const match = (score, id = 'acc-1') => ({ accounts: [{ account_id: id, legal_name: { score, is_business_name_detected: false } }] });
export const link = (...tokens) => ({ expiration: '2026-12-27T12:00:00Z', link_sessions: [{ finished_at: '2026-12-26T11:59:00Z', exit: null, results: { item_add_results: tokens.map(public_token => ({ public_token })) } }] });
export const plaidError = (error_code, status = 400) => () => new Response(JSON.stringify({ error_type: 'INVENTED', error_code, error_message: 'Ann Invented 1111222233' }), { status });

/** The whole way to an answer; `over` replaces single replies. */
export const flow = (over = {}) => ({
  [LINK]: link(PUBLIC_TOKEN), [EXCHANGE]: { access_token: ACCESS_TOKEN, item_id: 'item-invented' }, [AUTH]: auth(ach()), [MATCH]: match(95), [REMOVE]: { request_id: 'r' }, ...over,
});

const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
export const keyReply = (over = {}) => ({ key: { ...pair.publicKey.export({ format: 'jwk' }), alg: 'ES256', kid: KID, use: 'sig', expired_at: null, ...over } });
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
export const hookBody = (over = {}) => ({ webhook_type: 'LINK', webhook_code: 'SESSION_FINISHED', link_token: REF, public_tokens: [PUBLIC_TOKEN], status: 'SUCCESS', environment: 'production', ...over });

export function signed(body, { header = {}, claims = {}, at = NOW, key = pair.privateKey } = {}) {
  const rawBody = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const head = `${b64({ alg: 'ES256', kid: KID, typ: 'JWT', ...header })}.${b64({ iat: Math.floor(at / 1000), request_body_sha256: createHash('sha256').update(rawBody).digest('hex'), ...claims })}`;
  const signature = sign('sha256', Buffer.from(head), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return { headers: { 'plaid-verification': `${head}.${signature}` }, rawBody };
}

export function makePlaid({ table = {}, live = true, fetch, ...options } = {}) {
  const fake = fakeFetch(table);
  const adapter = createPlaidBank({ clientId: CLIENT_ID, secret: SECRET, environment: live ? 'production' : 'sandbox', webhookUrl: 'https://platform.invented.example/hook', fetch: fetch ?? fake.fetch, now: () => NOW, timeoutMs: 200, ...options });
  return { adapter, ...fake };
}

/** For contract-tests.js. */
export function plaidForContract(options) {
  const live = options.live ?? true;
  return {
    ...makePlaid({ ...options, table: {} }), ref: tokenOf(live), stated: STATED, host: `https://${live ? 'production' : 'sandbox'}.plaid.com`, secrets: [SECRET, CLIENT_ID, ACCESS_TOKEN, PUBLIC_TOKEN],
    tables: {
      start: { [START]: { link_token: tokenOf(live), expiration: '2026-12-27T12:00:00Z', hosted_link_url: 'https://secure.plaid.com/hl/invented' } },
      pending: { [LINK]: { expiration: '2026-12-27T12:00:00Z', link_sessions: [] } },
      confirmed: flow(),
      contradicted: flow({ [MATCH]: match(10) }),
    },
    make: (table) => makePlaid({ ...options, table: { [KEY]: keyReply(), ...table } }),
    webhook: async () => signed(hookBody({ link_token: tokenOf(live) })), forgetTable: { [LINK]: { expiration: '2026-12-27T12:00:00Z', link_sessions: [] } },
  };
}
