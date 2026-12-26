// backend/services/seller-risk/verification/boot.js — puts the parts of outside verification together from the environment (seller
// verification Task 3), for the gateway and for the command. In the gateway nothing is created, read or logged while everything is off
// (but the seller page looks for earlier requests), and what is on is made at its first use. What is missing (key, migration, Postgres) is a code in the answers of the service.
import { getDbOps } from '../../../shared/common/database-factory.js';
import { resolvePaymentsHashKey } from '../../payments/hash-key.js';
import { onPostgres, withLimit } from '../assess.js';
import { renewHonestAssessment } from '../record.js';
import { verificationConfig, verificationSecrets } from './config.js';
import { coded } from './http.js';
import { createPlaidBank } from './plaid-bank.js';
import { createVerificationService } from './service.js';
import { CHECK_NAMES, MAX_OPEN, createVerificationStore } from './store.js';
import { createStripeIdentity } from './stripe-identity.js';
import { verificationView } from './view.js';

/** The seller page does not wait longer for the requests. */
const VIEW_LIMIT_MS = 3_000;

const isAnyOn = (config) => CHECK_NAMES.some(c => config[c].status === 'on');

function createAdapter(check, env, { fetch, now }) {
  const secrets = verificationSecrets(env, check);
  if (secrets === null) return null;
  // by name: a spread of the secrets gives nothing
  if (check === 'identity') return createStripeIdentity({ secretKey: secrets.secretKey, webhookSecret: secrets.webhookSecret, fetch, now });
  return createPlaidBank({ clientId: secrets.clientId, secret: secrets.secret, environment: secrets.environment, webhookUrl: secrets.webhookUrl, fetch, now });
}

/** Null only for a seller who is gone, because that ends a request and its paid answer; everything else that goes wrong is an error. The
 *  db_ops of Postgres reject; those of SQLite log a failed read and say "nobody", so they are not asked. */
function sellerReader(db, isPostgres) {
  return async (sellerId) => {
    if (!isPostgres()) throw coded('not_postgres');
    const row = await db.getById('sellers', 'seller_id', sellerId);
    if (row === null) return null;
    if (row?.data === null || typeof row?.data !== 'object') throw coded('seller_unreadable');
    return row.data;
  };
}

/** @returns {{ config: object, keyReason: string|null, store: object, service: object, lacking: () => Promise<string[]>, viewOf: (seller: object) => Promise<object|null> }} keyReason: why there is no usable hash key. Reads nothing yet */
export function createVerificationRuntime({ env = process.env, getDb = getDbOps, fetch = (...args) => globalThis.fetch(...args), now = Date.now, isPostgres = onPostgres, viewLimitMs = VIEW_LIMIT_MS } = {}) {
  const config = verificationConfig(env), { secret: key = null, reason: keyReason = null } = resolvePaymentsHashKey(env);
  // the database is looked up at each call: it may not be there yet
  const db = Object.fromEntries(['raw', 'run', 'getById'].map(method => [method, async (...args) => getDb()[method](...args)]));
  const store = createVerificationStore({ db, isPostgres });
  const adapters = Object.fromEntries(CHECK_NAMES.map(check => [check, createAdapter(check, env, { fetch, now })]));
  const renew = (sellerId, options) => renewHonestAssessment({ db, sellerId, answersFor: (seller) => service.answersFor(seller), key, now, isPostgres, ...options });
  const service = createVerificationService({
    store, adapters, config, key, now, readSeller: sellerReader(db, isPostgres),
    onAnswered: (sellerId) => renew(sellerId),
    onMissing: async (sellerId) => await renew(sellerId, { onlyMissing: true }) === 'renewed',
  });
  /** The sellers whose assessment lacks an answer that was told, or of whom that cannot be seen; what refresh() would put in. Writes nothing. */
  async function lacking() {
    const found = [];
    for (let after = '', page; (page = await store.lacking(after)).length > 0; after = page.at(-1)) {
      for (const sellerId of page) if (await renew(sellerId, { onlyMissing: true, isLook: true }).catch(() => 'lacking') === 'lacking') found.push(sellerId);
      if (page.length < MAX_OPEN) break;
    }
    return found;
  }
  /** For the seller page; never rejects. */
  const limited = (read) => (...args) => withLimit(() => read(...args), viewLimitMs);
  const viewOf = (seller) => verificationView(seller, { store: { newestFor: limited(store.newestFor) }, config, key, answersFor: limited(service.answersFor), now });
  return { config, keyReason, store, service, lacking, viewOf };
}

/** What the gateway asks. The switches are looked at each time, the parts are made once. */
export function createGatewayPart(options = {}) {
  let runtime = null;
  const envOf = () => options.env ?? process.env;
  const isOn = () => isAnyOn(verificationConfig(envOf()));
  const parts = () => { runtime ??= createVerificationRuntime(options); return runtime; };
  const service = () => (isOn() ? parts().service : null);
  return {
    isOn, service,
    /** The outside checks for the seller page, see verificationView. Also read while off, because earlier requests stay to be seen; the parts for that are
     *  not kept. */
    viewOf: (seller) => (isOn() ? parts() : createVerificationRuntime(options)).viewOf(seller),
    /** The fields for recordHonestAssessment: earlier answers about the same details, so that a new run of the agent keeps them. Never throws; {} while off.
     *  When they cannot be read the run goes on without them, and the next refresh puts them in. */
    forAssessment(seller) {
      try {
        const verified = service()?.answersFor(seller).catch(() => undefined);
        return verified ? { verified, hashKey: resolvePaymentsHashKey(envOf()).secret } : {};
      } catch { return {}; }
    },
  };
}

export const sellerVerification = createGatewayPart();
