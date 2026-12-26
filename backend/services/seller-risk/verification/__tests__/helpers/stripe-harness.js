import { createHmac } from 'node:crypto';
import { createStripeIdentity } from '../../stripe-identity.js';
import { fakeFetch, NOW, REFERENCE } from './fake-fetch.js';

export const REF = 'vs_invented0000001';
export const WEBHOOK_SECRET = 'whsec_invented0000';
export const KEYS = { live: 'sk_live_invented0000', test: 'sk_test_invented0000' };
export const STATED = Object.freeze({ personName: 'Ann Invented', businessName: 'Invented Crates Ltd' });
const PATH = `/v1/identity/verification_sessions`;
export const START = `POST ${PATH}`, READ = `GET ${PATH}/${REF}`, CANCEL = `POST ${PATH}/${REF}/cancel`, REDACT = `POST ${PATH}/${REF}/redact`;

export const session = (over = {}) => ({
  id: REF, object: 'identity.verification_session', type: 'document', status: 'requires_input', last_error: null, livemode: true, client_reference_id: REFERENCE,
  url: 'https://verify.stripe.com/start/invented', verified_outputs: null, ...over,
});
export const verified = (first_name, last_name, over = {}) => session({ status: 'verified', url: null, verified_outputs: { first_name, last_name }, ...over });

export function signed(body, { secret = WEBHOOK_SECRET, at = NOW } = {}) {
  const rawBody = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const t = Math.floor(at / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
  return { headers: { 'stripe-signature': `t=${t},v1=${v1}` }, rawBody };
}
export const event = (over = {}) => ({ id: 'evt_invented1', type: 'identity.verification_session.verified', data: { object: session() }, ...over });

export function makeStripe({ table = {}, live = true, fetch, ...options } = {}) {
  const fake = fakeFetch(table);
  const adapter = createStripeIdentity({ secretKey: live ? KEYS.live : KEYS.test, webhookSecret: WEBHOOK_SECRET, fetch: fetch ?? fake.fetch, now: () => NOW, timeoutMs: 200, ...options });
  return { adapter, ...fake };
}

/** For contract-tests.js. */
export function stripeForContract(options) {
  const live = options.live ?? true;
  return {
    ...makeStripe({ ...options, table: {} }), ref: REF, stated: STATED, host: 'https://api.stripe.com', secrets: [KEYS.live, KEYS.test, WEBHOOK_SECRET],
    tables: {
      start: { [START]: session({ livemode: live }) },
      pending: { [READ]: session({ livemode: live }) },
      confirmed: { [READ]: verified('Ann', 'Invented', { livemode: live }) },
      contradicted: { [READ]: verified('Berta', 'Fictional', { livemode: live }) },
    },
    make: (table) => makeStripe({ ...options, table }),
    webhook: async () => signed(event()), forgetTable: { [REDACT]: session() },
  };
}
