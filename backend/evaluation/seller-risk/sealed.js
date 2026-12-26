// backend/evaluation/seller-risk/sealed.js — the machine as the baseline sees it (plan S1 Task 5): nothing goes out, nothing is
// stored. `fetch` and sockets throw and are counted, the database is a stand-in in memory, waiting takes no time, `Math.random` is
// seeded, and the settings are those of the installation without provider keys (API_MODE=free) and without a language model.
// It must be closed before the agent's modules are imported: they read some settings while they load. `restore` puts all back.
import net from 'net';
import { db_ops, setFactoryBackend } from '../../shared/common/database.js';
import { createRng } from '../../services/ato/simulator/rng.js';

const SETTINGS = { API_MODE: 'free', USE_REAL_APIS: 'false', USE_LLM: 'false', STREAMING_BACKEND: 'memory', CACHE_BACKEND: 'memory', MEMORY_BACKEND: 'memory', TEMPORAL_BACKEND: 'none' };
/** Without these keys the free tools ask only the services that need none, as in the present installation. */
const KEYS = ['ABUSEIPDB_API_KEY', 'EMAILREP_API_KEY', 'ABSTRACT_EMAIL_API_KEY', 'OPENCORPORATES_API_KEY', 'ONFIDO_API_KEY', 'HUNTER_API_KEY', 'MAXMIND_LICENSE_KEY',
  'PLAID_CLIENT_ID', 'PLAID_SECRET', 'DNB_API_KEY', 'DOWJONES_API_KEY',
  'SELLER_VERIFY_IDENTITY', 'SELLER_VERIFY_BANK', 'SELLER_VERIFY_LIVE', 'SELLER_VERIFY_DAILY_LIMIT', 'SELLER_VERIFY_STRIPE_KEY', 'SELLER_VERIFY_STRIPE_WEBHOOK_SECRET',
  'SELLER_VERIFY_PLAID_CLIENT_ID', 'SELLER_VERIFY_PLAID_SECRET', 'SELLER_VERIFY_PLAID_ENV', 'SELLER_VERIFY_PLAID_WEBHOOK_URL'];
const refused = () => Object.assign(new Error('sealed: nothing leaves the machine'), { code: 'sealed' });

/** `rows()`: what the table `sellers` holds now. Every other table is empty, and nothing that is written is kept. */
function standInDatabase(rows) {
  const answers = { getAll: (table) => (table === 'sellers' ? rows() : []), getById: () => null, count: () => 0 };
  return new Proxy({}, { get: (_t, name) => async (...args) => answers[name]?.(...args) ?? null });
}

export function sealMachine() {
  const before = { fetch: globalThis.fetch, connect: net.Socket.prototype.connect, setTimeout: globalThis.setTimeout, abortAfter: AbortSignal.timeout, random: Math.random,
    console: Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(k => [k, console[k]])), env: Object.fromEntries([...Object.keys(SETTINGS), ...KEYS].map(k => [k, process.env[k]])) };
  const tried = { requests: 0, byHost: {}, sockets: 0 };
  const state = { rows: [], draws: 0 };

  Object.assign(process.env, SETTINGS);
  for (const k of KEYS) delete process.env[k];
  globalThis.fetch = async (url) => {
    const { host } = new URL(typeof url === 'string' ? url : url.url ?? url.href);
    tried.requests++;
    tried.byHost[host] = (tried.byHost[host] ?? 0) + 1;
    throw refused();
  };
  net.Socket.prototype.connect = function connect() { tried.sockets++; throw refused(); };
  for (const k of Object.keys(before.console)) console[k] = () => {};
  setFactoryBackend(standInDatabase(() => state.rows));

  return {
    tried,
    db: db_ops,
    get draws() { return state.draws; },
    setSellers(rows) { state.rows = rows; },
    /** From here on no waiting (the tools play the delay of a network), and random numbers from this seed. */
    startRun(randomSeed) {
      const rng = createRng(`seller-baseline:${randomSeed}`);
      Math.random = () => { state.draws++; return rng.next(); };
      globalThis.setTimeout = (f, _ms, ...args) => setImmediate(f, ...args);
      AbortSignal.timeout = () => new AbortController().signal;
    },
    endRun() {
      Math.random = before.random;
      globalThis.setTimeout = before.setTimeout;
      AbortSignal.timeout = before.abortAfter;
    },
    restore() {
      this.endRun();
      globalThis.fetch = before.fetch;
      net.Socket.prototype.connect = before.connect;
      setFactoryBackend(null);
      Object.assign(console, before.console);
      for (const [k, v] of Object.entries(before.env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    },
  };
}
