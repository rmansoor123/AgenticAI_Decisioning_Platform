// seller verification Task 1: the switches. Off by default, and off with a reason when something does not fit.
import { describe, it, expect } from 'vitest';
import { verificationConfig, verificationSecrets } from '../config.js';

const STRIPE = { SELLER_VERIFY_IDENTITY: 'stripe', SELLER_VERIFY_STRIPE_KEY: 'sk_test_invented0000', SELLER_VERIFY_STRIPE_WEBHOOK_SECRET: 'whsec_invented0000' };
const PLAID = { SELLER_VERIFY_BANK: 'plaid', SELLER_VERIFY_PLAID_CLIENT_ID: 'invented-client', SELLER_VERIFY_PLAID_SECRET: 'invented-secret', SELLER_VERIFY_PLAID_ENV: 'sandbox', SELLER_VERIFY_PLAID_WEBHOOK_URL: 'https://platform.invented.example/hook' };
const off = (reason, provider = null) => ({ status: 'off', reason, provider, live: false });

describe('verificationConfig', () => {
  it('nothing set is off', () => {
    for (const env of [{}, { SELLER_VERIFY_IDENTITY: ' ', SELLER_VERIFY_BANK: '' }, null]) {
      expect(verificationConfig(env)).toEqual({ identity: off('not_configured'), bank: off('not_configured'), dailyLimit: 20 });
    }
  });
  it('keys without the switch, and keys of the older tools, turn nothing on', () => {
    const { SELLER_VERIFY_IDENTITY: _a, ...keys } = STRIPE;
    expect(verificationConfig({ ...keys, PLAID_CLIENT_ID: 'x', PLAID_SECRET: 'y' })).toMatchObject({ identity: off('not_configured'), bank: off('not_configured') });
    expect(verificationConfig({ SELLER_VERIFY_BANK: 'plaid', PLAID_CLIENT_ID: 'x', PLAID_SECRET: 'y' }).bank).toEqual(off('key_missing', 'plaid'));
  });
  it('test keys are on, not live', () => {
    const on = (provider) => ({ status: 'on', reason: null, provider, live: false });
    expect(verificationConfig({ ...STRIPE, ...PLAID })).toEqual({ identity: on('stripe'), bank: on('plaid'), dailyLimit: 20 });
  });
  it('says why it is off', () => {
    const identity = (over) => verificationConfig({ ...STRIPE, ...over }).identity;
    const bank = (over) => verificationConfig({ ...PLAID, ...over }).bank;
    expect(identity({ SELLER_VERIFY_IDENTITY: 'sk_live_pasted_here' })).toEqual(off('provider_unknown'));
    expect(identity({ SELLER_VERIFY_IDENTITY: 'plaid' })).toEqual(off('provider_unknown'));
    expect(identity({ SELLER_VERIFY_IDENTITY: 'constructor' })).toEqual(off('provider_unknown'));
    expect(identity({ SELLER_VERIFY_STRIPE_KEY: '' })).toEqual(off('key_missing', 'stripe'));
    expect(identity({ SELLER_VERIFY_STRIPE_KEY: 'pk_test_invented0000' })).toEqual(off('key_invalid', 'stripe'));
    expect(identity({ SELLER_VERIFY_STRIPE_WEBHOOK_SECRET: undefined })).toEqual(off('webhook_secret_missing', 'stripe'));
    expect(identity({ SELLER_VERIFY_STRIPE_WEBHOOK_SECRET: 'invented' })).toEqual(off('webhook_secret_invalid', 'stripe'));
    expect(bank({ SELLER_VERIFY_PLAID_SECRET: '' })).toEqual(off('key_missing', 'plaid'));
    expect(bank({ SELLER_VERIFY_PLAID_CLIENT_ID: 'a b' })).toEqual(off('key_invalid', 'plaid'));
    expect(bank({ SELLER_VERIFY_PLAID_ENV: '' })).toEqual(off('environment_missing', 'plaid'));
    expect(bank({ SELLER_VERIFY_PLAID_ENV: 'development' })).toEqual(off('environment_unknown', 'plaid'));
    expect(bank({ SELLER_VERIFY_PLAID_WEBHOOK_URL: '' })).toEqual(off('webhook_url_missing', 'plaid'));
    expect(bank({ SELLER_VERIFY_PLAID_WEBHOOK_URL: 'http://x.example' })).toEqual(off('webhook_url_invalid', 'plaid'));
  });
  it('a live key needs the live switch, spelled exactly', () => {
    for (const key of ['sk_live_invented0000', 'rk_live_invented0000']) {
      for (const live of [undefined, '', '1', 'TRUE', 'false']) expect(verificationConfig({ ...STRIPE, SELLER_VERIFY_STRIPE_KEY: key, SELLER_VERIFY_LIVE: live }).identity).toEqual(off('live_not_allowed', 'stripe'));
      expect(verificationConfig({ ...STRIPE, SELLER_VERIFY_STRIPE_KEY: key, SELLER_VERIFY_LIVE: 'true' }).identity).toMatchObject({ status: 'on', live: true });
    }
    expect(verificationConfig({ ...PLAID, SELLER_VERIFY_PLAID_ENV: 'production' }).bank).toEqual(off('live_not_allowed', 'plaid'));
    expect(verificationConfig({ ...PLAID, SELLER_VERIFY_PLAID_ENV: 'production', SELLER_VERIFY_LIVE: 'true' }).bank).toMatchObject({ status: 'on', live: true });
    expect(verificationConfig({ ...STRIPE, SELLER_VERIFY_LIVE: 'true' }).identity.live).toBe(false);
  });
  it('the daily limit; one that cannot be read allows nothing', () => {
    const limit = (v) => verificationConfig({ SELLER_VERIFY_DAILY_LIMIT: v }).dailyLimit;
    expect([limit(undefined), limit(' '), limit('5'), limit('0')]).toEqual([20, 20, 5, 0]);
    for (const v of ['-1', '2.5', 'many', '1e9', '99999']) expect(limit(v)).toBe(0);
  });
  it('holds no key', () => {
    const shown = JSON.stringify(verificationConfig({ ...STRIPE, ...PLAID }));
    expect(shown).not.toMatch(/invented/);
  });
});

describe('verificationSecrets', () => {
  it('null while off, otherwise what the adapter needs, not visible when logged', () => {
    expect(verificationSecrets({}, 'identity')).toBeNull();
    expect(verificationSecrets({ ...STRIPE, SELLER_VERIFY_STRIPE_KEY: 'sk_live_invented0000' }, 'identity')).toBeNull();
    const stripe = verificationSecrets(STRIPE, 'identity'), plaid = verificationSecrets(PLAID, 'bank');
    expect(stripe.secretKey).toBe('sk_test_invented0000');
    expect(stripe.webhookSecret).toBe('whsec_invented0000');
    expect(plaid.clientId).toBe('invented-client');
    expect(plaid.secret).toBe('invented-secret');
    expect(plaid.environment).toBe('sandbox');
    expect(JSON.stringify([stripe, plaid])).not.toMatch(/invented-secret|invented0000/);
  });
});
