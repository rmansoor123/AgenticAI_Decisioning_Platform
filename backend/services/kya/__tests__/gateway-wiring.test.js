// plan K1 Task 9-10 (rulings 17-18): the gateway mounts the KYA raw parser before any JSON parser, the ingress before the
// /api/kya routers, boots KYA after Payments and stops it on SIGTERM.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import http from 'http';
import express from 'express';
import cors from 'cors';
import { mountJsonParsers } from '../../../gateway/body-limits.js';
import { safetyCorsDelegate } from '../../../gateway/safety-cors.js';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { signRequest } from '../../../agents/core/agent-identity/signing.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { startKyaServices } from '../boot.js';
import { getKyaRuntime, setKyaRuntime } from '../runtime.js';
import { createKyaIngressRouter } from '../ingress.js';
import { operatorIdFor, signatureAgentFor } from '../ids.js';
import { APPLICATION, TEST_KEY } from './helpers/kya-world.js';

const server = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');
const limits = readFileSync(new URL('../../../gateway/body-limits.js', import.meta.url), 'utf8');
/** The lines of server.js that KYA depends on, each a whole statement at the start of its line, in the order they must run. */
const STEPS = {
  parsers: /^mountJsonParsers\(app\);/m,
  paymentsPack: /^ {4}try \{ await registerPaymentsPack\(\{ registry: safetyRuntime\.registry \}\); \}/m,
  kyaPack: /^ {4}try \{ await registerKyaPack\(\{ registry: safetyRuntime\.registry \}\); \} catch \(err\) \{ console\.warn\(`\[kya\] KYA_PACK registration failed: \$\{err\?\.code \|\| err\?\.name \|\| 'error'\}`\); \}/m,
  ingress: /^app\.use\('\/api\/kya\/agent', createKyaIngressRouter\(\{ getRuntime: getKyaRuntime \}\)\);/m,
  analystApi: /^app\.use\('\/api\/kya', createKyaAnalystRouter\(\{ getRuntime: getKyaRuntime, getReviewerStore: \(\) => governanceFor\(getSafetyRuntime\(\)\)\?\.reviewers \?\? null \}\)\);/m,
  api: /^app\.use\('\/api\/kya', createKyaRouter\(\{ getRuntime: getKyaRuntime \}\)\);/m,
  paymentsBoot: /^await startPaymentsServices\(\{/m,
  boot: /^await startKyaServices\(\{ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType, getSafetyRuntime, disputeReader: createAgentDisputeReader\(\{ getDb: getDbOps \}\) \}\);/m,
  notFound: /^app\.use\(\(req, res\) => \{\n {2}res\.status\(404\)/m,
  sigterm: /^process\.on\('SIGTERM', async \(\) => \{/m,
  stop: /^ {2}await stopKyaServices\(\);/m,
  close: /^ {2}server\.close\(/m,
  listen: /^server\.listen\(/m
};
const KYA_STEPS = ['kyaPack', 'ingress', 'analystApi', 'api', 'boot', 'stop'];
/** The steps that are missing, there twice, or not after the step before them. */
function misplaced(raw) {
  const source = raw.replace(/\/\*[\s\S]*?\*\//g, '');   // a line inside a block comment does not run
  let last = -1; const bad = [];
  for (const [step, re] of Object.entries(STEPS)) {
    const found = [...source.matchAll(new RegExp(re.source, 'gm'))];
    if (found.length !== 1 || found[0].index <= last) bad.push(step); else last = found[0].index;
  }
  return bad;
}
describe('gateway KYA wiring', () => {
  it('the raw 16 KiB parser is the first parser mounted', () => {
    const raw = limits.indexOf('app.use(INGRESS_BASE, ...kyaRawBodyParsers())');
    expect(raw).toBeGreaterThan(0);
    expect(raw).toBeLessThan(limits.indexOf('express.json('));
  });
  it('the ingress and then the API are mounted, KYA boots after Payments and stops on SIGTERM', () => {
    expect(misplaced(server)).toEqual([]);
  });
  it('KYA_PACK is registered directly after the Payments pack; the initSafety line (pinned by ATO) names no KYA pack', () => {
    const between = server.slice(STEPS.paymentsPack.exec(server).index, STEPS.kyaPack.exec(server).index).split('\n').slice(1).filter(l => l.trim());
    expect(between.every(l => l.trim().startsWith('//')), between.join('\n')).toBe(true);
    expect(server).toContain('const safetyRuntime = await initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] });');
    expect(server).toContain("import { registerKyaPack } from '../services/kya/policies/register-pack.js';");
  });
  it('a commented-out, argument-less, repeated or late line is found', () => {
    const line = (step) => STEPS[step].exec(server)[0];
    const without = (step, by = '') => server.replace(line(step), () => by);
    for (const step of KYA_STEPS) {
      expect(misplaced(without(step)), step).toContain(step);
      expect(misplaced(without(step, `// ${line(step)}`)), step).toContain(step);
      expect(misplaced(without(step, `/*\n${line(step)}\n*/`)), step).toContain(step);
      expect(misplaced(without(step, `/* off\n${line(step)}\n * for now */`)), step).toContain(step);
      expect(misplaced(`${without(step)}\n${line(step)}`).length, step).toBeGreaterThan(0);
      expect(misplaced(`${server}\n${line(step)}`), step).toContain(step);
    }
    for (const arg of ['getStreaming: getStreamingBackend, ', 'getStreamingBackendType, ', ', getSafetyRuntime', ', disputeReader: createAgentDisputeReader({ getDb: getDbOps })']) expect(misplaced(without('boot', line('boot').replace(arg, ''))), arg).toContain('boot');
  });
  it('no parser or router comes between the CORS policy and the parsers', () => {
    const mounts = [...server.matchAll(/^(?:app\.(?:use|get|post|put|patch|delete|all)|mountJsonParsers)\(.*$/gm)].map(m => m[0]);
    expect(mounts.slice(0, 2)).toEqual(['app.use(cors(safetyCorsDelegate(SAFETY_CORS_ORIGINS)));', 'mountJsonParsers(app);']);
  });
  it('boot reaches the composition only through a dynamic import', () => {
    const boot = readFileSync(new URL('../boot.js', import.meta.url), 'utf8');
    expect(boot).not.toMatch(/^import .*(services|monitor|kyb|redis-client)\.js/m);
  });
});

describe('the ingress composed as the gateway composes it', () => {
  let server; let origin;
  beforeAll(async () => {
    const app = express();
    app.use(cors(safetyCorsDelegate(['http://ui.test'])));
    mountJsonParsers(app);
    app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime: getKyaRuntime }));
    server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => new Promise(r => server.close(r)));
  afterEach(() => { vi.unstubAllEnvs(); setKyaRuntime(null); });

  /** A signed application; `sent` replaces the bytes on the wire. */
  const apply = (sent = null) => new Promise((resolve, reject) => {
    const key = testKey('root-1'); const path = '/api/kya/agent/operators/apply';
    const body = Buffer.from(JSON.stringify({ ...APPLICATION, rootKey: key.publicJwk }, null, 2));
    const created = Math.floor(Date.now() / 1000);
    const { headers } = signRequest({ privateKey: key.privateKey, method: 'POST', targetUri: origin + path, signatureAgent: signatureAgentFor(origin, operatorIdFor(key.keyid)), body, created, expires: created + 60, nonce: 'n'.repeat(22), keyid: key.keyid });
    const bytes = sent ?? body;
    const req = http.request(origin + path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'content-length': bytes.length } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => { const { verdict, codes } = JSON.parse(d); resolve([res.statusCode, verdict, codes]); });
    });
    req.on('error', reject); req.end(bytes);
  });
  const boot = (env = {}) => startKyaServices({ env: { KYA_HASH_KEY: TEST_KEY, KYA_INGRESS_ENABLED: 'true', KYA_INGRESS_ORIGIN: origin, ...env }, getDb: () => db, getStreaming: async () => null, getStreamingBackendType: () => 'memory', getRedis: () => null, isRedisAvailable: () => false, log: () => {} });
  let db = fakeQueryDb();

  it('is 404 by default, and 503 with the reason while KYA is off or not started', async () => {
    vi.stubEnv('KYA_INGRESS_ENABLED', '');
    expect(await apply()).toEqual([404, 'unverified', ['ingress_disabled']]);
    vi.stubEnv('KYA_INGRESS_ENABLED', 'true');
    expect(await apply()).toEqual([503, 'unverified', ['kya_unavailable']]);
    await boot({ KYA_HASH_KEY: '' });
    expect(await apply()).toEqual([503, 'unverified', ['hash_key_missing']]);
  });
  it('the verifier sees the received bytes; without Redis a good signature is unverified and nothing is registered', async () => {
    vi.stubEnv('KYA_INGRESS_ENABLED', 'true');
    db = fakeQueryDb();
    await boot();
    expect(await apply()).toEqual([403, 'unverified', ['replay_check_unavailable']]);
    const compact = Buffer.from(JSON.stringify({ ...APPLICATION, rootKey: testKey('root-1').publicJwk }));   // the same JSON, other bytes
    const [status, verdict] = await apply(compact);
    expect([status, verdict]).toEqual([401, 'invalid']);
    expect(db.calls.filter(c => c.op === 'insert').map(c => c.table)).toEqual(['kya_requests', 'kya_requests']);
  });
});
