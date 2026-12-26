// backend/services/seller-risk/verification/config.js — the switches of outside verification (seller verification Task 1). Nothing set is
// off; what does not fit is off with a reason, never half on. The variables are its own on purpose: PLAID_CLIENT_ID and PLAID_SECRET
// belong to the older onboarding tool, and setting them for one must not turn on the other. The config holds no key; the adapters get
// theirs from verificationSecrets, where they are non-enumerable as in services/payments/hash-key.js.
import { isHttps } from './contract.js';

export const DAILY_LIMIT = 20;

const text = (v) => (v === undefined || v === null ? '' : String(v).trim());
const STRIPE_KEY = /^(?:sk|rk)_(live|test)_\w{8,250}$/;
const isPlaidKey = (v) => /^[\w-]{4,200}$/.test(v);

/** Each one: { reason } or { live, secrets }. */
const PROVIDERS = {
  identity: {
    stripe(env) {
      const secretKey = text(env.SELLER_VERIFY_STRIPE_KEY), webhookSecret = text(env.SELLER_VERIFY_STRIPE_WEBHOOK_SECRET);
      if (!secretKey) return { reason: 'key_missing' };
      const mode = STRIPE_KEY.exec(secretKey)?.[1];
      if (!mode) return { reason: 'key_invalid' };
      if (!webhookSecret) return { reason: 'webhook_secret_missing' };
      if (!/^whsec_\S{8,250}$/.test(webhookSecret)) return { reason: 'webhook_secret_invalid' };
      return { live: mode === 'live', secrets: { secretKey, webhookSecret } };
    },
  },
  bank: {
    plaid(env) {
      const clientId = text(env.SELLER_VERIFY_PLAID_CLIENT_ID), secret = text(env.SELLER_VERIFY_PLAID_SECRET);
      const environment = text(env.SELLER_VERIFY_PLAID_ENV), webhookUrl = text(env.SELLER_VERIFY_PLAID_WEBHOOK_URL);
      if (!clientId || !secret) return { reason: 'key_missing' };
      if (!isPlaidKey(clientId) || !isPlaidKey(secret)) return { reason: 'key_invalid' };
      if (!environment) return { reason: 'environment_missing' };   // a Plaid key does not say which one it belongs to
      if (!['sandbox', 'production'].includes(environment)) return { reason: 'environment_unknown' };
      if (!webhookUrl) return { reason: 'webhook_url_missing' };
      if (!isHttps(webhookUrl)) return { reason: 'webhook_url_invalid' };
      return { live: environment === 'production', secrets: { clientId, secret, environment, webhookUrl } };
    },
  },
};
const SWITCHES = { identity: 'SELLER_VERIFY_IDENTITY', bank: 'SELLER_VERIFY_BANK' };

function resolve(check, env) {
  const provider = text(env?.[SWITCHES[check]]);
  const off = (reason, name = null) => ({ status: { status: 'off', reason, provider: name, live: false }, secrets: null });
  if (!provider) return off('not_configured');
  if (!Object.hasOwn(PROVIDERS[check], provider)) return off('provider_unknown');   // the value is not repeated: it may be a pasted key
  const { reason, live, secrets } = PROVIDERS[check][provider](env);
  if (reason) return off(reason, provider);
  if (live && text(env.SELLER_VERIFY_LIVE) !== 'true') return off('live_not_allowed', provider);
  return { status: { status: 'on', reason: null, provider, live }, secrets };
}

/** One that cannot be read allows nothing: each started check costs money. */
function dailyLimitOf(env) {
  const raw = text(env?.SELLER_VERIFY_DAILY_LIMIT);
  if (!raw) return DAILY_LIMIT;
  return /^\d{1,4}$/.test(raw) ? Number(raw) : 0;
}

/** @returns {{ identity: { status: 'on'|'off', reason: string|null, provider: string|null, live: boolean }, bank: object, dailyLimit: number }} */
export const verificationConfig = (env = process.env) => ({ identity: resolve('identity', env).status, bank: resolve('bank', env).status, dailyLimit: dailyLimitOf(env) });

/** The keys for createStripeIdentity or createPlaidBank, null while off. Read them by name: spreading or logging gives nothing. */
export function verificationSecrets(env, check) {
  const { secrets } = resolve(check, env);
  if (secrets === null) return null;
  return Object.defineProperties({}, Object.fromEntries(Object.entries(secrets).map(([k, value]) => [k, { value }])));
}
