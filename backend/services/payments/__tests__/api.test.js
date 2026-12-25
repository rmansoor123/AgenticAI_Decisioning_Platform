// R8 / ruling 17: open routes carry counts and codes only; /checkouts needs the admin token and is masked; strict query
// validation; migration missing -> 503 on data routes, /status still answers.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { AtoLinkage } from '../ato-linkage.js';
import { INGESTION_STATUS_KEYS, INGESTION_STATUS_WITHHELD } from '../status-view.js';
import { createPaymentsRiskRouter, CHECKOUTS_PAGE_MAX } from '../api.js';
import { checkoutEvent, issuerEvent, TEST_KEY } from './helpers/events.js';
import { withCheckDigit } from '../../../agents/core/payment-risk/__tests__/helpers/luhn.js';
import { luhnValid } from '../../../agents/core/payment-risk/pan-guard.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC } from '../constants.js';
import { CampaignStore } from '../campaigns/store.js';
import { campaignIdFor } from '../../../agents/core/payment-risk/campaign-ids.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';

const TOKEN = 'test-admin-token';
const NOW = Date.parse('2026-12-10T12:30:00.000Z');
let server, base, ing;

beforeAll(async () => {
  const db = fakeQueryDb();
  ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, log: () => {}, clock: () => NOW });
  for (let i = 1; i <= 3; i++) {
    const id = `00000${i}`;
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: `PCE-TEST-${id}`, checkoutId: `CHK-TEST-${id}`, ts: `2026-12-10T12:0${i}:00.000Z` }));
    await ing.ingest(ISSUER_TOPIC, issuerEvent({ eventId: `PIE-TEST-${id}`, checkoutId: `CHK-TEST-${id}`, ts: `2026-12-10T12:0${i}:02.000Z` }));
  }
  // Plan P4 (R8): one ACTIVE campaign so the open /overview scan covers the intelligence counts (keys and ids must not leak).
  const hx = createKeyedHasher(TEST_KEY);
  const members = ['BYR-OVA', 'BYR-OVB', 'BYR-OVC'].map(b => ({ key: hx.infraKey('account', b), runId: 'PSIM-1_20261210T1200' }));
  const ship = hx.infraKey('shipping', 'adr_' + 'o'.repeat(32));
  await new CampaignStore({ getDb: () => db }).upsert({ campaignId: campaignIdFor(ship), status: 'ACTIVE', version: 'pay-campaign-v1', keyId: hx.keyId, members, infrastructure: [{ kind: 'shipping', key: ship }], seedKinds: ['shipping'], checkouts: [{ checkoutId: 'CHK-TEST-000001', runId: 'PSIM-1_20261210T1200' }], firstSeenAt: '2026-12-10T12:00:00.000Z', lastSeenAt: '2026-12-10T12:03:00.000Z', detectedAt: '2026-12-10T12:05:00.000Z', updatedAt: '2026-12-10T12:05:00.000Z', simulated: true });
  const runtime = { ingestionStatus: { enabled: true, reason: null }, ingestion: ing };
  const leaky = { ingestionStatus: { enabled: true, reason: null }, ingestion: { status: () => ({ ingested: 1, keyId: 'abcd1234', secret: TEST_KEY, lastBuyer: 'BYR-ABCDEFGHIJ', rejectedBy: { ok: 1, 'bad <x>': 2 } }) } };
  const missing = { query: async () => { throw Object.assign(new Error('relation "pay_scores" does not exist'), { code: '42P01' }); }, getById: async () => null };
  const app = express();
  const admin = requireSafetyAdminRead({ getToken: () => TOKEN });
  app.use('/p', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => runtime, adminRead: admin, now: () => NOW }));
  app.use('/leaky', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => leaky, adminRead: admin, now: () => NOW }));
  app.use('/missing', createPaymentsRiskRouter({ getDb: () => missing, getRuntime: () => null, adminRead: admin, now: () => NOW }));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server?.close());

const get = (path, token) => fetch(`${base}${path}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));
const LEAK = /CHK-|BYR-|ctok_|cfp_|adr_|dvk_|ipk_|100\.72\.|dfp_|990001|SLR-|PCX-|PSIM-|pi[acdibs]_/;

describe('open routes', () => {
  it('/status is whitelisted: counts, codes and the key id, never the key or an id', async () => {
    const r = await get('/p/status');
    expect(r.status).toBe(200);
    expect(r.body.data.ingestion).toMatchObject({ enabled: true, ingested: 3, issuerIngested: 3 });
    expect(r.body.data.ingestion).not.toHaveProperty('keyId');   // the hash key id stays admin-side (controller ruling)
    expect(JSON.stringify(r.body)).not.toMatch(LEAK);
    const leaky = await get('/leaky/status');
    expect(JSON.stringify(leaky.body)).not.toContain(TEST_KEY);
    expect(JSON.stringify(leaky.body)).not.toMatch(/BYR-|bad <x>/);
    expect(leaky.body.data.ingestion).not.toHaveProperty('keyId');
    expect(JSON.stringify(leaky.body)).not.toContain('abcd1234');
    expect(leaky.body.data.ingestion.rejectedBy).toEqual({ ok: 1 });
  });
  it('/overview carries counts only and is cached', async () => {
    const r = await get('/p/overview?hours=24');
    expect(r.status).toBe(200);
    expect(r.body.data.scores.scored).toBe(3);
    expect(r.body.data.checkouts.issuer.approved).toBe(3);
    expect(r.body.data.intelligence).toEqual({ model: { scored: 0, unavailable: 0, byBand: { low: 0, grey: 0, high: 0 } }, campaigns: { active: 1, closed24h: 0, accountsInActive: 3 }, truncated: false });
    expect(r.body.data).not.toHaveProperty('intelligenceMigrationRequired');
    expect(JSON.stringify(r.body)).not.toMatch(LEAK);
    for (const bad of ['0', '721', 'x', '1e3']) expect((await get(`/p/overview?hours=${bad}`)).status).toBe(400);
  });
  it('a missing migration answers 503 on data routes; /status still answers', async () => {
    expect((await get('/missing/overview')).body).toMatchObject({ success: false, migrationRequired: true });
    expect((await get('/missing/overview')).status).toBe(503);
    expect((await get('/missing/checkouts', TOKEN)).status).toBe(503);
    expect((await get('/missing/status')).status).toBe(200);
  });
});

describe('/overview intelligence (plan P4 R8): counts only, degrades, never a 500', () => {
  const overviewWith = async (campaignsFail) => {
    const db = fakeQueryDb();
    const wrapped = { ...db, query: async (table, ...a) => { if (table === 'pay_campaigns') throw campaignsFail; return db.query(table, ...a); }, getById: (...a) => db.getById(...a) };
    const app = express();
    app.use('/i', createPaymentsRiskRouter({ getDb: () => wrapped, getRuntime: () => null, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => NOW }));
    const srv = await new Promise(r => { const s2 = app.listen(0, () => r(s2)); });
    try { return await fetch(`http://127.0.0.1:${srv.address().port}/i/overview?hours=24`).then(async x => ({ status: x.status, body: await x.json() })); } finally { srv.close(); }
  };
  it('without migration 029: intelligence null and intelligenceMigrationRequired; the rest still answers', async () => {
    const r = await overviewWith(Object.assign(new Error('relation "pay_campaigns" does not exist'), { code: '42P01' }));
    expect(r.status).toBe(200);
    expect(r.body.data.intelligence).toBeNull();
    expect(r.body.data.intelligenceMigrationRequired).toBe(true);
    expect(r.body.data.scores).toBeTruthy();
  });
  it('any other campaign read error: intelligence null without the migration flag', async () => {
    const r = await overviewWith(new Error('connection reset'));
    expect(r.status).toBe(200);
    expect(r.body.data.intelligence).toBeNull();
    expect(r.body.data).not.toHaveProperty('intelligenceMigrationRequired');
  });
});

describe('admin /checkouts', () => {
  it('requires the admin token', async () => {
    expect((await get('/p/checkouts')).status).toBe(401);
    expect((await get('/p/checkouts', 'wrong')).status).toBe(401);
  });
  it('is masked: no token, fingerprint, address hash, device or IP key, BIN or full buyer id', async () => {
    const r = await get('/p/checkouts?hours=24', TOKEN);
    expect(r.status).toBe(200);
    expect(r.body.data.checkouts).toHaveLength(3);
    const c = r.body.data.checkouts[0];
    expect(c).toMatchObject({ checkoutId: 'CHK-TEST-000003', buyer: 'BYR-…GHIJ', card: { brand: 'visa', type: 'credit', country: 'US', last4: '•••• 4242' }, shipping: 'none', issuer: { decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true } });
    expect(c.score).toMatchObject({ band: expect.stringMatching(/^(low|grey|high|critical)$/) });
    const json = JSON.stringify(r.body);
    expect(json).not.toMatch(/ctok_|cfp_|adr_|dvk_|ipk_|dfp_|100\.72\.|990001|BYR-ABCDEFGHIJ/);
  });
  it('validates every parameter and pages', async () => {
    for (const q of ['band=red', `limit=${CHECKOUTS_PAGE_MAX + 1}`, 'offset=-1', 'hours=721', 'limit=0']) expect((await get(`/p/checkouts?${q}`, TOKEN)).status).toBe(400);
    const page = await get('/p/checkouts?limit=1&offset=1', TOKEN);
    expect(page.body.data.checkouts.map(c => c.checkoutId)).toEqual(['CHK-TEST-000002']);
  });
});

describe('status whitelist covers the real status() key sets', () => {
  it('whitelist + withheld == PaymentsIngestion.status() + AtoLinkage.status() + boot keys (no silent leak, no silent vanish)', () => {
    const db = fakeQueryDb();
    const real = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, log: () => {}, clock: () => NOW });   // real AtoLinkage included
    const ingestionKeys = Object.keys(real.status());
    const linkageKeys = Object.keys(new AtoLinkage({ getDb: () => db }).status());
    for (const k of linkageKeys) expect(ingestionKeys).toContain(k);      // linkage counters really are merged into status()
    const real2 = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, log: () => {}, clock: () => NOW });
    const bootKeys = ['enabled', 'reason', 'statusError'];
    const expected = new Set([...ingestionKeys, ...Object.keys(real2.status()), ...bootKeys]);
    const covered = new Set([...Object.keys(INGESTION_STATUS_KEYS), ...INGESTION_STATUS_WITHHELD]);
    expect([...expected].filter(k => !covered.has(k))).toEqual([]);                     // every real key is decided
    expect([...covered].filter(k => !expected.has(k))).toEqual([]);                     // no stale key
    expect(INGESTION_STATUS_WITHHELD).toEqual(['keyId']);
    for (const k of INGESTION_STATUS_WITHHELD) expect(INGESTION_STATUS_KEYS).not.toHaveProperty(k);
  });
  it('boot status reason codes (weights / key / migration) pass through the open route', async () => {
    const reasons = ['hash_key_missing', 'hash_key_invalid', 'migration_026_missing', 'weights_invalid:weights_checksum_mismatch', 'db_probe_failed:ECONNREFUSED', 'start_failed:boom', 'kafka_unavailable', 'disabled_by_env'];
    const db = fakeQueryDb();
    const app = express();
    let current = { ingestionStatus: { enabled: false, reason: null }, ingestion: null };
    app.use('/b', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => current, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => NOW }));
    const srv = await new Promise(r => { const s2 = app.listen(0, () => r(s2)); });
    try {
      for (const reason of reasons) {
        current = { ingestionStatus: { enabled: false, reason }, ingestion: null };
        const r = await fetch(`http://127.0.0.1:${srv.address().port}/b/status`).then(x => x.json());
        expect(r.data.ingestion).toEqual({ enabled: false, reason });
      }
    } finally { srv.close(); }
  });
});

describe('adversarial injected rows never reach any response', () => {
  it('raw IP, PAN-shaped string and token in unexpected fields are absent from open and admin responses', async () => {
    const db = fakeQueryDb();
    const PAN_SHAPED = withCheckDigit('4' + '1'.repeat(14));   // Luhn-valid, built at runtime: no PAN literal in the file
    expect(luhnValid(PAN_SHAPED)).toBe(true);
    const evil = { rawIp: '203.0.113.77', ip: '203.0.113.78', note: PAN_SHAPED, pan: PAN_SHAPED, token: 'ctok_zzzzzzzzzzzzzzzzzzzzzzzz', secret: 'sekret-value-xyz' };
    const ing2 = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, log: () => {}, clock: () => NOW });
    await ing2.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-ADV-000001', checkoutId: 'CHK-ADV-000001', ts: '2026-12-10T12:05:00.000Z' }));
    // inject extras directly into the stored rows (as a corrupted or hostile writer could)
    const ck = await db.getById('pay_checkouts', 'checkout_id', 'CHK-ADV-000001');
    const sc = await db.getById('pay_scores', 'checkout_id', 'CHK-ADV-000001');
    const data = (r) => (typeof r.data === 'string' ? JSON.parse(r.data) : (r.data ?? r));
    await db.insert('pay_checkouts', 'checkout_id', 'CHK-ADV-000001', { ...data(ck), ...evil, issuer: { ...(data(ck).issuer || {}), decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true, ...evil } });
    await db.insert('pay_scores', 'checkout_id', 'CHK-ADV-000001', { ...data(sc), ...evil, factors: [{ feature: 'f', points: 1, ...evil }] });
    const app = express();
    app.use('/a', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => ({ ingestionStatus: { enabled: true, reason: null }, ingestion: { status: () => ({ ingested: 1, ...evil, rejectedBy: { ...evil, ok: 1 } }) } }), adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => NOW }));
    const srv = await new Promise(r => { const s2 = app.listen(0, () => r(s2)); });
    try {
      const u = (p, t) => fetch(`http://127.0.0.1:${srv.address().port}${p}`, { headers: t ? { 'X-Safety-Admin-Token': t } : {} }).then(x => x.text());
      const bodies = [await u('/a/status'), await u('/a/overview?hours=720'), await u('/a/checkouts?hours=720', TOKEN), await u('/a/checkouts?hours=720&band=low', TOKEN), await u('/a/checkouts?hours=720&band=high', TOKEN)];
      for (const b of bodies) expect(b).not.toContain(PAN_SHAPED);
      for (const b of bodies) expect(b).not.toMatch(/203\.0\.113|ctok_|sekret|cfp_|adr_|dvk_|ipk_|dfp_|990001/);
      expect(bodies[2]).toContain('CHK-ADV-000001');   // the admin row really was returned
      expect(bodies[0]).toContain('"ingested":1');
      for (const b of [bodies[0], bodies[1]]) expect(b).not.toMatch(/CHK-|BYR-|SLR-/);
    } finally { srv.close(); }
  });
});

describe('/overview cache and window snapping', () => {
  it('serves a second request within the TTL without touching the database; reloads after it', async () => {
    const db = fakeQueryDb();
    let queries = 0;
    const counted = { ...db, query: (...a) => { queries++; return db.query(...a); }, getById: (...a) => db.getById(...a) };
    let t = NOW;
    const app = express();
    app.use('/c', createPaymentsRiskRouter({ getDb: () => counted, getRuntime: () => null, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => t, overviewTtlMs: 1000 }));
    const srv = await new Promise(r => { const s2 = app.listen(0, () => r(s2)); });
    const u = (p) => fetch(`http://127.0.0.1:${srv.address().port}${p}`).then(x => x.json());
    try {
      await u('/c/overview?hours=24');
      const first = queries;
      expect(first).toBeGreaterThan(0);
      await Promise.all([u('/c/overview?hours=24'), u('/c/overview?hours=20')]);   // 20 snaps to the 24 bucket: same key
      expect(queries).toBe(first);
      t += 1500;
      await u('/c/overview?hours=24');
      expect(queries).toBeGreaterThan(first);
    } finally { srv.close(); }
  });
  it('snaps hours up to a fixed set, so distinct cache keys are bounded', async () => {
    expect((await get('/p/overview?hours=2')).body.data.hours).toBe(6);
    expect((await get('/p/overview?hours=169')).body.data.hours).toBe(720);
    expect((await get('/p/overview?hours=1')).body.data.hours).toBe(1);
    expect((await get('/p/overview?hours=721')).status).toBe(400);
  });
});
