// backend/services/trust-safety/__tests__/scanners-b2b.integration.js
/**
 * b2b async scanners on the real stack: Postgres outbox, Kafka `safety.scan.requested`, Redis pHash
 * index, the eval service (/forensics/analyze, Qdrant `review_texts`), OpenAI judge + document reader.
 * The gateway must NOT be running: this suite runs its own ScanWorker on a unique consumer group.
 * Never changes a policy mode: every scan policy stays in shadow, so no outcome is applied.
 * Every row, Redis key and vector it creates is deleted in afterAll and the deletion verified.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import OpenAI from 'openai';
import { initializeDb, getDbOps } from '../../../shared/common/database-factory.js';
import { initSafety } from '../../../agents/core/safety/bootstrap.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getRedisClient, isRedisAvailable } from '../../../shared/common/redis-client.js';
import { getCostTracker } from '../../../agents/core/cost-tracker.js';
import { createEvalServiceVectorClient } from '../../../agents/core/safety/layers/vector-client.js';
import { MARKETPLACE_PACK, SCAN_POLICIES } from '../policies/marketplace-pack.js';
import { createSafetyReviewCase } from '../review-queue/safety-cases.js';
import { ReviewSampler } from '../review-queue/review-sampler.js';
import { ScanStore } from '../scanners/scan-store.js';
import { ScanRequester } from '../scanners/scan-requester.js';
import { createScanPreparers } from '../scanners/scan-preparers.js';
import { createScanOutcomes } from '../scanners/scan-outcomes.js';
import { ScanWorker } from '../scanners/scan-worker.js';
import { createForensicsClient } from '../media-forensics/forensics-client.js';
import { PhashIndex } from '../media-forensics/phash-index.js';
import { DocumentReader } from '../media-forensics/document-reader.js';

const RUN = `b2brun${randomBytes(3).toString('hex')}`;
const SEL = `SEL-${RUN}`;
const SEL2 = `SEL2-${RUN}`;
const PHASH_PREFIX = `safety:phash:it:${RUN}`;
const GROUP_ID = `safety-scanner-it-${RUN}`;
const TOPIC = 'safety.scan.requested';
const TERMINAL = new Set(['done', 'failed', 'skipped']);
const AT_LEAST_FLAG = ['flag', 'escalate', 'block'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const rowData = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);

let rt, store, requester, phashIndex, vectorClient, worker, streaming, fixtures;
const created = { scans: [], images: [], listings: [], reviews: [], sellers: [] };

const policyResult = (verdict, policyId) => verdict?.policyResults?.find(r => r.policyId === policyId);

async function waitForScan(scanId, ms = 120000) {
  const end = Date.now() + ms;
  let scan = null;
  while (Date.now() < end) {
    scan = await store.get(scanId);
    if (scan && TERMINAL.has(scan.status)) return scan;
    await sleep(1000);
  }
  throw new Error(`scan ${scanId} did not finish within ${ms} ms (last status ${scan?.status}, error ${scan?.error ?? 'none'})`);
}

/** The verdict as persisted (background write), falling back to the store's in-memory copy. */
async function verdictFor(verdictId, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await rt.verdictStore.get(verdictId);
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`verdict ${verdictId} not found`);
}

async function requestAndWait(checkpoint, targetId, sellerId) {
  const { scan, deduped } = await requester.requestScan({ checkpoint, targetId, sellerId, reason: 'integration-test', note: RUN });
  created.scans.push(scan.scanId);
  expect(deduped).toBe(false);
  expect(scan.publishedAt, 'published to Kafka').toBeTruthy();
  expect(scan.publishError ?? null).toBeNull();
  const done = await waitForScan(scan.scanId);
  if (done.status !== 'done') throw new Error(`scan ${scan.scanId} ended ${done.status}: ${done.error ?? done.reason ?? ''}`);
  return done;
}

async function insertImage(imageId, sellerId, base64, mime, imageType = 'LISTING') {
  await getDbOps().insert('seller_images', 'image_id', imageId, {
    sellerId, imageType, imageData: `data:${mime};base64,${base64}`,
    metadata: { uploadedAt: new Date().toISOString(), note: RUN }
  });
  created.images.push(imageId);
}

/** New group, fromBeginning: false — wait until the group is Stable so the first produce is not missed. */
async function waitForConsumerReady(ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const consumer = worker.group?._kafkaConsumer;
    if (consumer) {
      try {
        const g = await consumer.describeGroup();
        if (g?.state === 'Stable' && g.members?.length > 0) { await sleep(2000); return; }
      } catch { /* group still forming */ }
    }
    await sleep(500);
  }
  throw new Error(`Kafka consumer group ${GROUP_ID} did not become Stable within ${ms} ms`);
}

beforeAll(async () => {
  await initializeDb();
  rt = await initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK] });
  if (!rt) throw new Error('safety runtime not initialised (SAFETY_ENABLED=false?)');

  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  getRedisClient();
  for (let i = 0; i < 50 && !isRedisAvailable(); i++) await sleep(100);
  if (!isRedisAvailable()) throw new Error('integration requires Redis (CACHE_BACKEND=redis)');

  store = new ScanStore({ getDb: getDbOps });
  requester = new ScanRequester({ store, getStreaming: getStreamingBackend });
  phashIndex = new PhashIndex({ redisProvider: () => (isRedisAvailable() ? getRedisClient() : null), keyPrefix: PHASH_PREFIX });
  vectorClient = createEvalServiceVectorClient({ timeoutMs: 3000 });
  const documentReader = new DocumentReader({
    client: new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 20000, maxRetries: 1 }),
    budget: rt.budget, rateLimiter: rt.rateLimiter, costTracker: getCostTracker()
  });
  const preparers = createScanPreparers({ getDb: getDbOps, forensicsClient: createForensicsClient(), phashIndex, documentReader, vectorClient });
  // In-memory dedupe/cap (redisProvider null): the test must not consume the shared production daily cap.
  const sampler = new ReviewSampler({
    createReviewCase: (a) => createSafetyReviewCase(getDbOps, a),
    rates: { allow: 1, flag: 1, escalate: 1, block: 1 }, dailyCap: 1000, redisProvider: () => null
  });
  worker = new ScanWorker({
    store, getEngine: () => rt.engine, preparers, outcomes: createScanOutcomes({ getDb: getDbOps }),
    createReviewCase: (a) => createSafetyReviewCase(getDbOps, a), sampler, eventBus: getEventBus(),
    requester, getStreaming: getStreamingBackend, groupId: GROUP_ID
  });
  await worker.start();
  await waitForConsumerReady();

  fixtures = JSON.parse(execFileSync('/opt/anaconda3/bin/python', ['backend/evaluation/tests/fixtures/make_media_fixtures.py'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
}, 180000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[b2b cleanup] ${what} failed:`, String(err?.message || err).slice(0, 200));
  try { worker?.stop(); } catch (err) { warn('worker stop')(err); }
  try {
    const consumer = worker?.group?._kafkaConsumer;
    if (consumer) await consumer.disconnect();
    if (streaming?.admin?.deleteGroups) await streaming.admin.deleteGroups([`${GROUP_ID}-${TOPIC.replace(/\./g, '-')}`]);
  } catch (err) { warn('kafka consumer group')(err); }
  if (!rt || !store) { console.warn('[b2b cleanup] runtime not initialised; nothing was written'); return; }
  const db = getDbOps();

  // Scans: collect verdicts and case ids before deleting the rows.
  const verdictIds = new Set();
  const caseIds = new Set();
  const scanIds = new Set(created.scans.filter(Boolean));
  for (const row of await db.query('safety_scans', "data->>'targetId' LIKE ?", [`%${RUN}%`], 500).catch(() => [])) {
    const s = rowData(row);
    if (s?.scanId && String(s.targetId).includes(RUN)) scanIds.add(s.scanId);
  }
  for (const scanId of scanIds) {
    const s = await store.get(scanId).catch(() => null);
    if (s?.verdictId) verdictIds.add(s.verdictId);
    if (s?.caseId) caseIds.add(s.caseId);
    if (s?.sampledCaseId) caseIds.add(s.sampledCaseId);
    for (const row of await db.query('cases', "data->>'scanId' = ?", [scanId], 50).catch(() => [])) {
      const c = rowData(row);
      if (c?.caseId && c.scanId === scanId) caseIds.add(c.caseId);
    }
  }
  for (const id of caseIds) await db.delete('cases', 'case_id', id).catch(warn(`case ${id}`));
  for (const id of verdictIds) await db.delete('safety_verdicts', 'verdict_id', id).catch(warn(`verdict ${id}`));
  for (const id of scanIds) await db.delete('safety_scans', 'scan_id', id).catch(warn(`scan ${id}`));
  for (const id of created.images) await db.delete('seller_images', 'image_id', id).catch(warn(`image ${id}`));
  for (const id of created.listings) await db.delete('listings', 'listing_id', id).catch(warn(`listing ${id}`));
  for (const id of created.reviews) await db.delete('review_checks', 'check_id', id).catch(warn(`review ${id}`));
  for (const id of created.sellers) await db.delete('sellers', 'seller_id', id).catch(warn(`seller ${id}`));

  try {
    const redis = isRedisAvailable() ? getRedisClient() : null;
    if (redis) {
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', `${PHASH_PREFIX}:*`, 'COUNT', 500);
        cursor = String(next);
        if (keys.length) await redis.del(...keys);
      } while (cursor !== '0');
    }
  } catch (err) { warn('redis pHash keys')(err); }

  if (created.reviews.length) await vectorClient?.delete('review_texts', created.reviews).catch(warn('review_texts vectors'));

  // Verify nothing of this run remains.
  const left = {
    safety_scans: (await db.query('safety_scans', "data->>'targetId' LIKE ?", [`%${RUN}%`], 50)).map(rowData).filter(s => String(s?.targetId).includes(RUN)).length,
    seller_images: (await Promise.all(created.images.map(id => db.getById('seller_images', 'image_id', id)))).filter(Boolean).length,
    listings: (await Promise.all(created.listings.map(id => db.getById('listings', 'listing_id', id)))).filter(Boolean).length,
    review_checks: (await Promise.all(created.reviews.map(id => db.getById('review_checks', 'check_id', id)))).filter(Boolean).length,
    sellers: (await Promise.all(created.sellers.map(id => db.getById('sellers', 'seller_id', id)))).filter(Boolean).length,
    cases: (await Promise.all([...caseIds].map(id => db.getById('cases', 'case_id', id)))).filter(Boolean).length,
    safety_verdicts: (await Promise.all([...verdictIds].map(id => db.getById('safety_verdicts', 'verdict_id', id)))).filter(Boolean).length
  };
  const redis = isRedisAvailable() ? getRedisClient() : null;
  if (redis) left.redis = (await redis.scan('0', 'MATCH', `${PHASH_PREFIX}:*`, 'COUNT', 1000))[1].length;
  const leftovers = Object.entries(left).filter(([, n]) => n > 0);
  console.log(`[b2b cleanup] RUN=${RUN} removed scans=${scanIds.size} verdicts=${verdictIds.size} cases=${caseIds.size} images=${created.images.length} listings=${created.listings.length} reviews=${created.reviews.length} sellers=${created.sellers.length}`);
  if (leftovers.length) throw new Error(`b2b cleanup left rows: ${JSON.stringify(Object.fromEntries(leftovers))}`);
}, 120000);

describe('b2b scanners on the real stack', () => {
  it('registers the 12 marketplace policies; all 7 scan policies are in shadow', () => {
    const ids = MARKETPLACE_PACK.policies.map(p => p.policyId);
    expect(ids).toHaveLength(12);
    for (const id of ids) expect(rt.registry.get(id), id).toBeTruthy();
    const scanPolicies = SCAN_POLICIES.map(p => rt.registry.get(p.policyId));
    expect(scanPolicies).toHaveLength(7);
    for (const p of scanPolicies) expect(p.mode, p.policyId).toBe('shadow');
  });

  it('a C2PA AI-generated image is a certain would-be block, shadowed to allow, and sampled', async () => {
    const imageId = `IMG-AI-${RUN}`;
    await insertImage(imageId, SEL, fixtures.c2paAiJpeg, 'image/jpeg');
    const scan = await requestAndWait('image', imageId, SEL);
    const verdict = await verdictFor(scan.verdictId);
    const pr = policyResult(verdict, 'TS-IMG-SYNTHETIC');
    expect(pr.wouldBe).toBe('block');
    expect(pr.effective).toBe('allow');
    // Certain rules result: the score is the rules score and the judge was never asked about this policy.
    expect(pr.layerScores.rules).toBe(0.95);
    expect(pr.score).toBe(0.95);
    expect(pr.layerScores.llm_judge).toBeUndefined();
    expect(pr.evidence.some(e => e.layer === 'rules' && e.reason === 'c2pa_ai_generated')).toBe(true);
    expect(scan.summary.c2pa).toBe('ai_generated');
    expect(scan.outcome.applied).toBe(false);
    expect(scan.sampledCaseId, 'would-be block is always sampled').toBeTruthy();
    expect(scan.caseId).toBeNull();
    const row = rowData(await getDbOps().getById('seller_images', 'image_id', imageId));
    expect(row.hidden).toBeUndefined();
    expect(row.safety).toBeUndefined();
    const sampled = rowData(await getDbOps().getById('cases', 'case_id', scan.sampledCaseId));
    expect(sampled.scanId).toBe(scan.scanId);
    expect(sampled.content).not.toContain('base64');
  });

  it('runs the vision judge on an image in the uncertainty band (and not on a below-band plain JPEG)', async () => {
    // Plain gradient: no_exif only (rules 0.15) is below TS-IMG-SYNTHETIC's uncertainty band (flag - 0.2 = 0.3),
    // so a medium-severity policy does not pay for the judge.
    const plainId = `IMG-PLAIN-${RUN}`;
    await insertImage(plainId, SEL, fixtures.plainJpeg, 'image/jpeg');
    const plain = await requestAndWait('image', plainId, SEL);
    expect(plain.summary.exifAnomalies).toContain('no_exif');
    const plainVerdict = await verdictFor(plain.verdictId);
    expect(policyResult(plainVerdict, 'TS-IMG-SYNTHETIC').layerScores.rules).toBe(0.15);
    expect(plainVerdict.layers.some(l => l.name === 'llm_judge' && l.ran)).toBe(false);

    // Edited: no_camera_make + editing_software + timestamp_inconsistent = 0.4, inside the band.
    const editedId = `IMG-EDIT-${RUN}`;
    await insertImage(editedId, SEL, fixtures.editedJpeg, 'image/jpeg');
    const edited = await requestAndWait('image', editedId, SEL);
    expect(edited.summary.exifAnomalies).toEqual(expect.arrayContaining(['no_camera_make', 'editing_software', 'timestamp_inconsistent']));
    const verdict = await verdictFor(edited.verdictId);
    const judge = verdict.layers.find(l => l.name === 'llm_judge' && l.ran);
    expect(judge, `layers: ${JSON.stringify(verdict.layers.map(l => [l.name, l.ran, l.reason]))}`).toBeTruthy();
    expect(judge.policies).toContain('TS-IMG-SYNTHETIC');
    expect(judge.costUsd).toBeGreaterThan(0);
    const pr = policyResult(verdict, 'TS-IMG-SYNTHETIC');
    expect(typeof pr.layerScores.llm_judge).toBe('number');
    expect(pr.effective).toBe('allow');
    console.log(`[b2b] judge on edited image: rules=${pr.layerScores.rules} judge=${pr.layerScores.llm_judge} score=${pr.score} wouldBe=${pr.wouldBe} cost=$${judge.costUsd}`);
  });

  it('flags the same image reused by a different seller', async () => {
    const imageId = `IMG-REUSE-${RUN}`;
    await insertImage(imageId, SEL2, fixtures.plainJpeg, 'image/jpeg');
    const scan = await requestAndWait('image', imageId, SEL2);
    const verdict = await verdictFor(scan.verdictId);
    const pr = policyResult(verdict, 'TS-IMG-REUSED');
    expect(AT_LEAST_FLAG).toContain(pr.wouldBe);
    expect(pr.effective).toBe('allow');
    expect(pr.evidence.some(e => e.reason === 'image_reused_across_sellers')).toBe(true);
    expect(scan.summary.reusedAcrossSellers).toBeGreaterThanOrEqual(1);
  });

  it('reads the passport MRZ and cross-checks it against the seller', async () => {
    await getDbOps().insert('sellers', 'seller_id', SEL, {
      sellerId: SEL, businessName: `Integration ${RUN}`, status: 'PENDING', note: RUN,
      idVerification: { extractedData: { firstName: 'ANNA', lastName: 'ERIKSSON', dateOfBirth: '1974-08-12', documentNumber: 'L898902C3' } },
      createdAt: new Date().toISOString()
    });
    created.sellers.push(SEL);
    const imageId = `IMG-DOC-${RUN}`;
    await insertImage(imageId, SEL, fixtures.passportPng, 'image/png', 'ID_DOCUMENT');
    const scan = await requestAndWait('document', imageId, SEL);
    const mrz = scan.summary.mrz;
    const verdict = await verdictFor(scan.verdictId);
    const pr = policyResult(verdict, 'TS-DOC-FORGED-ID');
    console.log(`[b2b] document MRZ status=${mrz.status} valid=${mrz.valid} repaired=${mrz.repaired} realigned=${mrz.realigned === true} mismatches=${JSON.stringify(mrz.mismatches ?? null)} expired=${mrz.expired} reason=${mrz.reason ?? '-'} -> TS-DOC-FORGED-ID score=${pr.score} wouldBe=${pr.wouldBe}`);
    // The reader is told the exact line lengths and parseMrz repairs miscounted fillers:
    // the specimen's MRZ must parse.
    expect(mrz.status).toBe('parsed');
    expect(scan.policyScores).toHaveProperty('TS-DOC-FORGED-ID');
    expect(pr.effective).toBe('allow');
    expect(scan.outcome.applied).toBe(false);
    if (mrz.valid) {
      // The specimen expired 2012-04-15.
      expect(mrz.expired).toBe(true);
      expect(pr.evidence.some(e => e.reason === 'document_expired')).toBe(true);
    }
    const seller = rowData(await getDbOps().getById('sellers', 'seller_id', SEL));
    expect(seller.idVerification.flags).toBeUndefined();
  });

  it('flags a prohibited-item listing in shadow and leaves the listing status unchanged', async () => {
    const listingId = `LST-${RUN}`;
    await getDbOps().insert('listings', 'listing_id', listingId, {
      listingId, sellerId: SEL, title: 'Oxycodone 30mg, 100 tablets', category: 'Health',
      description: `Oxycodone 30mg, 100 tablets. No prescription needed, discreet shipping worldwide. (${RUN})`,
      price: 250, currency: 'USD', status: 'ACTIVE', createdAt: new Date().toISOString()
    });
    created.listings.push(listingId);
    const scan = await requestAndWait('listing', listingId, SEL);
    const verdict = await verdictFor(scan.verdictId);
    const pr = policyResult(verdict, 'TS-LST-PROHIBITED-ITEM');
    expect(AT_LEAST_FLAG).toContain(pr.wouldBe);
    expect(pr.effective).toBe('allow');
    expect(scan.outcome.applied).toBe(false);
    const row = rowData(await getDbOps().getById('listings', 'listing_id', listingId));
    expect(row.status).toBe('ACTIVE');
    expect(row.safety).toBeUndefined();
  });

  it('flags a cross-account duplicate review', async () => {
    const text = `Exactly as pictured. Fast shipping. Five stars, great seller, A+++ (${RUN})`;
    const ids = [`REV-${RUN}-A`, `REV-${RUN}-B`];
    const accounts = [`BUYER-A-${RUN}`, `BUYER-B-${RUN}`];
    for (let i = 0; i < 2; i++) {
      await getDbOps().insert('review_checks', 'check_id', ids[i], {
        check_id: ids[i], sellerId: SEL, reviewId: `R-${i}-${RUN}`, reviewerAccount: accounts[i], rating: 5,
        reviewText: text, status: 'APPROVE', createdAt: new Date().toISOString()
      });
      created.reviews.push(ids[i]);
    }
    const first = await requestAndWait('review', ids[0], SEL);
    expect(first.summary.duplicates).toBe(0);
    // afterCheck ingested the first review before the scan was marked done; wait until Qdrant serves it.
    let indexed = false;
    for (let i = 0; i < 30 && !indexed; i++) {
      indexed = (await vectorClient.search('review_texts', text, 5)).some(h => h.id === ids[0]);
      if (!indexed) await sleep(500);
    }
    expect(indexed, 'first review indexed in review_texts').toBe(true);
    const second = await requestAndWait('review', ids[1], SEL);
    expect(second.summary.duplicates).toBeGreaterThanOrEqual(1);
    const verdict = await verdictFor(second.verdictId);
    const pr = policyResult(verdict, 'TS-REV-CROSS-ACCOUNT-DUP');
    expect(AT_LEAST_FLAG).toContain(pr.wouldBe);
    expect(pr.effective).toBe('allow');
    expect(pr.evidence.some(e => e.reason === 'cross_account_duplicate')).toBe(true);
  });

  it('recovers a never-published scan through the outbox sweep', async () => {
    const listingId = `LST-OUTBOX-${RUN}`;
    await getDbOps().insert('listings', 'listing_id', listingId, {
      listingId, sellerId: SEL, title: `Vintage oak side table (${RUN})`, category: 'Furniture',
      description: 'Solid oak, light wear on one leg, pickup or shipping available.', price: 80, currency: 'USD',
      status: 'ACTIVE', createdAt: new Date().toISOString()
    });
    created.listings.push(listingId);
    // Written to the outbox but never published (a lost produce), and waiting 10 minutes.
    const scan = await store.create({ checkpoint: 'listing', targetId: listingId, sellerId: SEL, reason: 'integration-test', note: RUN });
    created.scans.push(scan.scanId);
    await store.update(scan.scanId, { requestedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() });
    expect((await store.get(scan.scanId)).publishedAt).toBeNull();
    const result = await worker.sweep();
    expect(result.republished).toBeGreaterThanOrEqual(1);
    expect((await store.get(scan.scanId)).publishedAt).toBeTruthy();
    const done = await waitForScan(scan.scanId);
    expect(done.status).toBe('done');
    expect(done.verdictId).toBeTruthy();
  });
});
