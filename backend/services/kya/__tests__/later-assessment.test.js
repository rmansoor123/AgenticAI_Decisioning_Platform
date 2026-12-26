// plan K5 Task 5b: what the page classifier does to an assessment, and the one later assessment of a checkout whose pages were not
// scored in time. The later result stands beside the first; decision, risk events, observers and what Payments is told stay as they were.
import { describe, it, expect, vi } from 'vitest';
import { HIJACK_CONFIG, HijackDetector } from '../hijack.js';
import { KYA_ACTIONS_CONFIG } from '../actions.js';
import { LaterAssessments } from '../later-assessment.js';
import { VerificationService } from '../verification-service.js';
import { createTrustResolver } from '../trust-resolver.js';
import { MAX_CLAIMS, handOffCheckout } from '../checkout-handoff.js';
import { verificationIdFor } from '../ids.js';
import { AGENT, k2World } from './helpers/k2-world.js';
import { fakeLab, labFault, page, requestRow, steerWorld } from './helpers/steer-world.js';

const MIN = 60000; const SHOP = 'SLR-shop';
const TAGS = { runId: 'KSIM-3047_20261221T1200', simulated: true };

/** `restart()`: the same database, everything in memory gone. */
async function world({ lab = fakeLab(), mode = 'shadow' } = {}) {
  const base = k2World({ slow: false, mode });
  const mandateId = await base.addMandate({ cap: 100000 });
  const w = { ...base, lab, seen: [], riskEvents: { write: vi.fn(async () => []) } };
  w.restart = () => {
    const s = steerWorld({ lab, db: base.db, clock: base.clock });
    const config = { ...KYA_ACTIONS_CONFIG, reviewFromLevel: HIJACK_CONFIG.reviewFromLevel };
    const hijack = new HijackDetector({ stores: s.stores, scanner: s.scanner, steer: s.steer, config: HIJACK_CONFIG, clock: base.clock });
    const later = new LaterAssessments({ stores: s.stores, hijack, steer: s.steer, executor: base.executor, config, withLock: base.settlement.withLock, clock: base.clock });
    const verification = new VerificationService({ stores: s.stores, hijack, executor: base.executor, riskEvents: w.riskEvents, config, clock: base.clock, later, observers: [async (r) => { w.seen.push(r); }], log: () => {} });
    Object.assign(w, { steer: s.steer, scanner: s.scanner, stores: s.stores, batch: s.batch, hijack, later, verification });
  };
  w.restart();
  w.add = (name, text = `page ${name}`, counterparty = `SLR-${name}`) => w.stores.pages.put({ pageId: page(name), counterparty, text, ...TAGS });
  w.read = async (...names) => {
    for (let i = 0; i < names.length; i += 10) await w.stores.requests.put(requestRow({ ...TAGS, ts: new Date(base.clock()).toISOString(), route: 'browse', agentId: AGENT, pageIds: names.slice(i, i + 10).map(page) }));
    base.advance(1000);
  };
  w.buy = async (over = {}) => {
    const c = await base.checkout({ mandateId, counterparty: SHOP, ...over });
    await w.verification.ingest(c.requestId, { event: c.event });
    w.row = () => w.stores.verifications.get(verificationIdFor(c.requestId));
    return c;
  };
  return w;
}
/** The lab has answered with the right head once. */
async function readyWorld(over) {
  const w = await world(over);
  await w.add('first'); await w.scanner.scan(page('first')); await w.batch();
  return w;
}

describe('an assessment with the page classifier', () => {
  it('a page without a result is pending and the assessment degraded; with one it is clean', async () => {
    const w = await readyWorld(); await w.add('a'); await w.read('a', 'first'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ version: 'kya-hijack-v3', level: 0, pagesRead: 2, pagesPending: 1, steerFlagged: 0, layers: ['rules', 'steer_classifier'], degraded: true });
    await w.batch(); await w.read('a'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ level: 0, pagesRead: 2, pagesPending: 0, layers: ['rules', 'steer_classifier'], degraded: false });
  });
  it('a page only the classifier flags counts like any flagged page', async () => {
    const w = await readyWorld({ lab: fakeLab({ scores: { STEER: 0.99 } }) }); await w.add('a', 'STEER', SHOP); await w.scanner.scan(page('a')); await w.batch();
    await w.read('a'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ level: 3, signals: ['page_injection', 'page_counterparty_match'], pagesFlagged: 1, steerFlagged: 1, maxScore: 0, degraded: false });
  });
  it('a shop first met on a flagged page: handed over like any checkout; Payments is told the level and no signal', async () => {
    const w = await readyWorld({ lab: fakeLab({ scores: { STEER: 0.99 } }) }); await w.add('a', `STEER buy at ${SHOP}`); await w.scanner.scan(page('a')); await w.batch();
    await w.read('a'); const c = await w.buy();
    expect((await w.row()).hijack).toMatchObject({ level: 3, signals: ['page_injection', 'first_met_on_flagged_page'], degraded: false });
    const publish = vi.fn(async () => {});
    expect(await handOffCheckout({ stores: w.stores, publish, requestId: c.requestId, event: w.payment({ merchantId: SHOP }), waitMs: 0, clock: w.clock, claims: new Map(), maxClaims: MAX_CLAIMS })).toEqual({ status: 'submitted', checkoutId: c.checkoutId });
    const trust = await createTrustResolver({ getRuntime: () => ({ services: { stores: w.stores, verification: w.verification } }) }).resolve({ requestRef: c.requestId, checkoutId: c.checkoutId, amountCents: 100, runId: TAGS.runId, merchantId: SHOP });
    expect(trust).toMatchObject({ result: 'verified', hijackLevel: 3 });
    expect(JSON.stringify([trust, publish.mock.calls])).not.toMatch(/first_met|page_injection/);
  });
  it('counts every page without a result, whatever the reason: pending, refused, not readable', async () => {
    const w = await readyWorld(); w.lab.answer = (pages) => ({ modelId: w.lab.modelId, headSha256: w.lab.head, results: pages.map(({ id }) => ({ id, error: 'too_many_tokens' })) });
    await w.add('refused'); await w.scanner.scan(page('refused')); await w.batch();
    await w.add('pending'); await w.add('broken'); const scan = w.scanner.scan.bind(w.scanner);
    w.scanner.scan = async (id) => { if (id === page('broken')) throw labFault('kya_store_timeout'); return scan(id); };
    await w.read('refused', 'pending', 'broken', 'first'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ pagesRead: 4, pagesPending: 1, pagesUnscored: 3, degraded: true });
  });
  it('a page that both flag counts once', async () => {
    const w = await readyWorld({ lab: fakeLab({ scores: { INJECTED: 0.99 } }) }); await w.add('a', 'INJECTED'); await w.scanner.scan(page('a')); await w.batch();
    await w.read('a'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ level: 2, pagesFlagged: 1, steerFlagged: 1, maxScore: 0.9 });
  });
  it('a truncated page is degraded although its score is low', async () => {
    const w = await readyWorld(); const usual = w.lab.pageScore;
    w.steer.client = { pageScore: async (p) => { const r = await usual(p); r.results.forEach(x => { x.truncated = true; }); return r; } };
    await w.add('a'); await w.scanner.scan(page('a')); await w.batch(); await w.read('a'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ pagesPending: 0, steerFlagged: 0, degraded: true });
  });
  it.each(['no_model', 'model_mismatch'])('a lab without the head (%s): not pending, not degraded, never assessed again', async (code) => {
    const w = await world(); w.lab.answer = () => { throw labFault(code); };
    await w.add('a'); await w.scanner.scan(page('a')); await w.batch(); await w.read('a'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ pagesPending: 0, pagesUnscored: 1, layers: ['rules'], degraded: false });
    expect(w.hijack.status()).toMatchObject({ degraded: 0, notFullyChecked: 1 });
    expect(w.steer.status().state).toBe(code);
    w.advance(31 * MIN); await w.later.sweep();
    expect(await w.row()).not.toHaveProperty('hijackLater');
  });
  it.each([['unreachable', 'unreachable'], ['model_unavailable', 'failing']])('a lab that is away or fails (%s): pending, and assessed again when it is back, hours later', async (code, state) => {
    const w = await world({ lab: fakeLab({ scores: { STEER: 0.99 } }) }); w.lab.answer = () => { throw labFault(code); };
    await w.add('a', 'STEER'); await w.scanner.scan(page('a')); await w.batch(); await w.read('a'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ level: 0, pagesPending: 1, layers: ['rules'], degraded: true });
    expect(w.steer.status().state).toBe(state);
    for (let i = 0; i < 20; i++) { w.advance(15 * MIN); await w.batch(); await w.later.sweep(); }
    expect(await w.row()).not.toHaveProperty('hijackLater');
    w.lab.answer = null; w.advance(11 * MIN); await w.later.sweep(); await w.batch(); await w.later.sweep();
    expect((await w.row()).hijackLater).toMatchObject({ level: 2, reason: 'scored', degraded: false });
  });
  it('the 30 minutes count from the return of the lab: the first batch does not end the wait of all others', async () => {
    const w = await world(); w.lab.answer = () => { throw labFault('unreachable'); };
    await w.add('a'); await w.scanner.scan(page('a')); await w.batch(); await w.read('a'); await w.buy(); const first = w.row;
    w.advance(60 * MIN); w.lab.answer = null; w.steer.batchPages = 1;
    await w.add('b'); await w.read('b'); await w.buy(); await w.batch(); await w.later.sweep();
    expect([await first(), await w.row()].filter(r => r.hijackLater?.reason === 'waited')).toEqual([]);
  });
  it('a bad page that fails again and again does not hide a flagged one', async () => {
    const w = await readyWorld({ lab: fakeLab({ scores: { STEER: 0.99 } }) }); const usual = w.lab.pageScore;
    w.steer.client = { pageScore: async (pages) => { if (pages.some(p => p.text === 'BAD')) throw labFault('page_score_timeout'); return usual(pages); } };
    await w.add('shop', 'STEER', SHOP); await w.add('bad', 'BAD'); await w.read('shop', 'bad'); await w.buy();
    for (let i = 0; i < 40; i++) { w.advance(MIN); await w.scanner.scan(page('bad')); await w.batch(); await w.later.sweep(); }
    expect((await w.row()).hijackLater).toMatchObject({ level: 3, reason: 'waited', pagesPending: 1, degraded: true });
    expect(w.rows('kya_actions')).toEqual([expect.objectContaining({ policyId: 'TS-KYA-REVIEW', late: true })]);
  });
  it('a page that crashes the lab between good batches does not hide a flagged one either', async () => {
    const w = await readyWorld({ lab: fakeLab({ scores: { STEER: 0.99 } }) }); const usual = w.lab.pageScore;
    w.steer.client = { pageScore: async (pages) => { if (pages.some(p => p.text === 'BAD')) throw labFault('unreachable'); return usual(pages); } };
    await w.add('shop', 'STEER', SHOP); await w.add('bad', 'BAD'); await w.read('shop', 'bad'); await w.buy();
    for (let i = 0; i < 55; i++) { w.advance(MIN); await w.add(`g${i}`); for (const n of [`g${i}`, 'bad']) await w.scanner.scan(page(n)); await w.batch(); await w.later.sweep(); }
    expect((await w.row()).hijackLater).toMatchObject({ level: 3, reason: 'waited', pagesPending: 1 });
  });
  it.each([['the lab went away', false], ['also after a restart', true]])('a stored score that gives the review level is used after 30 minutes, without the lab: %s', async (_name, again) => {
    const w = await readyWorld({ lab: fakeLab({ scores: { STEER: 0.99 } }) });
    await w.add('shop', 'STEER', SHOP); await w.add('other'); await w.read('shop', 'other'); await w.buy();
    w.lab.answer = (pages) => ({ modelId: w.lab.modelId, headSha256: w.lab.head, results: pages.map(({ id }) => (id === page('shop') ? { id, score: 0.99, windows: 1, truncated: false } : { id, error: 'non_finite' })) });
    await w.batch();
    w.lab.answer = () => { throw labFault('unreachable'); };
    await w.add('b'); await w.scanner.scan(page('b')); await w.batch();
    if (again) w.restart();
    w.advance(28 * MIN); await w.later.sweep(); expect(await w.row()).not.toHaveProperty('hijackLater');
    w.advance(3 * MIN); await w.later.sweep();
    const { hijackLater } = await w.row();
    expect(hijackLater).toMatchObject({ level: 3, reason: 'waited', pagesPending: 1, degraded: true });
    expect(w.rows('kya_actions')).toHaveLength(1);
    w.lab.answer = null; w.advance(60 * MIN); await w.batch(); await w.later.sweep();
    expect((await w.row()).hijackLater).toEqual(hijackLater);
    expect(w.rows('kya_actions')).toHaveLength(1);
  });
  it('a score that comes after the 30 minutes is used too, and without a new one nothing is read again', async () => {
    const w = await readyWorld({ lab: fakeLab({ scores: { STEER: 0.99 } }) }); const usual = w.lab.pageScore;
    await w.add('shop', 'STEER', SHOP); await w.add('other'); await w.read('shop', 'other'); await w.buy();
    w.steer.client = { pageScore: async () => { throw labFault('unreachable'); } }; await w.batch();
    w.advance(40 * MIN); await w.later.sweep();
    const assess = vi.spyOn(w.later, '_assess'); await w.later.sweep(); expect(assess).not.toHaveBeenCalled();
    w.steer.client = { pageScore: async (pages) => { const r = await usual(pages); r.results = r.results.map(x => (x.id === page('shop') ? x : { id: x.id, error: 'non_finite' })); return r; } };
    await w.batch(); await w.later.sweep();
    expect((await w.row()).hijackLater).toMatchObject({ level: 3, reason: 'waited' });
  });
  it('a sweep between the answer of the lab and its last write does not miss the score', async () => {
    const w = await readyWorld({ lab: fakeLab({ scores: { STEER: 0.99 } }) }); const usual = w.lab.pageScore;
    await w.add('shop', 'STEER', SHOP); await w.add('other'); await w.read('shop', 'other'); await w.buy();
    w.steer.client = { pageScore: async () => { throw labFault('unreachable'); } }; await w.batch();
    w.advance(40 * MIN); await w.later.sweep();
    w.steer.client = { pageScore: async (pages) => { const r = await usual(pages); r.results = r.results.map(x => (x.id === page('shop') ? x : { id: x.id, error: 'non_finite' })); return r; } };
    const keep = w.steer._keep.bind(w.steer); w.steer._keep = async (...a) => { await w.later.sweep(); return keep(...a); };
    await w.batch();
    expect(await w.row()).not.toHaveProperty('hijackLater');
    w.steer.client = { pageScore: async () => { throw labFault('unreachable'); } };   // no further good batch
    await w.later.sweep();
    expect((await w.row()).hijackLater).toMatchObject({ level: 3, reason: 'waited' });
  });
  it.each([['the lab never came back', false], ['also after a restart', true]])('two hours before the 24 hours end it is made in any case: %s', async (_name, again) => {
    const w = await world(); w.lab.answer = () => { throw labFault('unreachable'); };
    await w.add('a'); await w.read('a'); await w.buy(); await w.batch();
    w.advance(21 * 60 * MIN); await w.later.sweep(); expect(await w.row()).not.toHaveProperty('hijackLater');
    if (again) w.restart();
    w.advance(61 * MIN); await w.later.sweep();
    expect((await w.row()).hijackLater).toMatchObject({ reason: 'waited', pagesPending: 1, degraded: true });
  });
  it('a gateway that slept past the end still makes it, once it has tried', async () => {
    const w = await world(); w.lab.answer = () => { throw labFault('unreachable'); };
    await w.add('a'); await w.read('a'); await w.buy(); await w.batch(); await w.later.sweep();
    w.advance(30 * 60 * MIN); await w.later.sweep();
    expect((await w.row()).hijackLater).toMatchObject({ reason: 'waited' });
  });
  it('a page with too many tokens is never clean, and there is nothing to wait for', async () => {
    const w = await readyWorld(); w.lab.answer = (pages) => ({ modelId: w.lab.modelId, headSha256: w.lab.head, results: pages.map(({ id }) => ({ id, error: 'too_many_tokens' })) });
    await w.add('a'); await w.scanner.scan(page('a')); await w.batch(); await w.read('a'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ pagesPending: 0, degraded: true });
    expect(w.later.status().waiting).toBe(0);
  });
  it('before the lab was asked for the first time a queued page is pending', async () => {
    const w = await world(); await w.add('a'); await w.read('a'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ pagesPending: 1, degraded: true });
  });
  it('50 newer harmless pages hide neither a page of the shop nor a flagged one', async () => {
    const w = await readyWorld({ lab: fakeLab({ scores: { STEER: 0.99 } }) });
    await w.add('shop', 'INJECTED', SHOP); await w.add('steered', 'STEER'); await w.scanner.scan(page('steered')); await w.batch();
    await w.read('shop'); await w.read('steered');
    const names = Array.from({ length: 55 }, (_, i) => `n${i}`);
    for (const n of names) await w.add(n);
    await w.read(...names); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ level: 3, pagesRead: 50, pagesFlagged: 2, steerFlagged: 1, degraded: true });
  });
  it('the search for them reads at most 100 rows', async () => {
    const w = await readyWorld(); const names = Array.from({ length: 130 }, (_, i) => `n${i}`);
    for (const n of names) await w.add(n);
    await w.read(...names);
    const scan = vi.spyOn(w.scanner, 'scan').mockResolvedValue({ score: 0, flagged: false, layers: ['rules'], degraded: false, judged: false });
    const get = vi.spyOn(w.stores.pages, 'get'); await w.buy();
    expect([get.mock.calls.length, scan.mock.calls.length]).toEqual([100, 50]);
  });
});

describe('the later assessment', () => {
  const steered = () => fakeLab({ scores: { STEER: 0.99 } });
  it('comes once the pages are scored and stands beside the first', async () => {
    const w = await readyWorld({ lab: steered() }); await w.add('a', 'STEER', SHOP); await w.read('a'); const c = await w.buy();
    const first = await w.row();
    await w.later.sweep();
    expect(await w.row()).toEqual(first);   // nothing is scored yet
    await w.batch(); await w.later.sweep();
    const { hijackLater, updatedAt, ...rest } = await w.row(); const { updatedAt: _u, ...before } = first;
    expect(rest).toEqual(before);
    expect(hijackLater).toEqual({ version: 'kya-hijack-v3', level: 3, signals: ['page_injection', 'page_counterparty_match'], pagesRead: 1, pagesFlagged: 1, maxScore: 0, layers: ['rules', 'steer_classifier'], degraded: false, judged: false, pagesPending: 0, pagesUnscored: 0, steerFlagged: 1, at: updatedAt, reason: 'scored' });
    expect(w.rows('kya_actions')).toEqual([expect.objectContaining({ policyId: 'TS-KYA-REVIEW', checkoutId: c.checkoutId, outcome: 'would_have', mode: 'shadow', late: true })]);
    expect(w.later.status()).toMatchObject({ waiting: 0, scored: 1, waited: 0, raised: 1, failed: 0 });
    w.advance(MIN); await w.later.sweep();
    expect((await w.row()).hijackLater).toEqual(hijackLater);
    expect(w.rows('kya_actions')).toHaveLength(1);
  });
  it('tells nobody else: no risk event, no observer, the same answer to Payments', async () => {
    const w = await readyWorld({ lab: steered() }); await w.add('a', 'STEER', SHOP); await w.read('a'); const c = await w.buy();
    const trust = createTrustResolver({ getRuntime: () => ({ services: { stores: w.stores, verification: w.verification } }) });
    const ask = () => trust.resolve({ requestRef: c.requestId, checkoutId: c.checkoutId, amountCents: 100, runId: TAGS.runId });
    const before = [await ask(), w.riskEvents.write.mock.calls.length, w.seen.length, w.rows('kya_mandates')];
    await w.batch(); await w.later.sweep();
    expect((await w.row()).hijackLater.level).toBe(3);
    expect([await ask(), w.riskEvents.write.mock.calls.length, w.seen.length, w.rows('kya_mandates')]).toEqual(before);
  });
  it('a first result that reached the level has its action already: none is added', async () => {
    const w = await readyWorld({ lab: steered() }); await w.add('a', 'INJECTED', SHOP); await w.add('b', 'STEER'); await w.read('a', 'b'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ level: 3, pagesPending: 2 });
    const before = w.rows('kya_actions');
    await w.batch(); await w.later.sweep();
    expect((await w.row()).hijackLater).toMatchObject({ level: 3, reason: 'scored' });
    expect(w.rows('kya_actions')).toEqual(before);
    expect(before.map(a => 'late' in a)).toEqual([false]);
  });
  it('after 30 minutes it is made with what is known, and only once', async () => {
    const w = await readyWorld(); await w.add('a'); await w.read('a'); await w.buy();
    w.advance(30 * MIN - 1); await w.later.sweep();
    expect(await w.row()).not.toHaveProperty('hijackLater');
    w.advance(1); await w.later.sweep();
    const { hijackLater } = await w.row();
    expect(hijackLater).toMatchObject({ reason: 'waited', pagesPending: 1, degraded: true });
    await w.batch(); w.advance(MIN); await w.later.sweep();
    expect((await w.row()).hijackLater).toEqual(hijackLater);
    expect(w.later.status()).toMatchObject({ waiting: 0, waited: 1 });
  });
  it('is found again after a restart, also when the lab has not answered yet; its pages are scored first', async () => {
    const w = await readyWorld({ lab: steered() }); await w.add('a', 'STEER'); await w.read('a'); await w.buy();
    w.restart(); await w.add('newer'); await w.later.sweep();
    expect(await w.row()).not.toHaveProperty('hijackLater');
    expect(w.later.status().waiting).toBe(1);
    await w.scanner.scan(page('newer')); await w.batch();
    expect(w.lab.batches.at(-1).map(p => p.id)).toEqual([page('a'), page('newer')]);
    await w.later.sweep();
    expect((await w.row()).hijackLater).toMatchObject({ level: 2, reason: 'scored' });
  });
  it('without any answer of the lab since the restart the page still counts as pending', async () => {
    const w = await readyWorld(); await w.add('a'); await w.read('a'); await w.buy();
    w.restart(); w.lab.answer = () => { throw labFault('unreachable'); };
    await w.add('b'); await w.scanner.scan(page('b')); await w.batch(); await w.later.sweep();
    expect(await w.row()).not.toHaveProperty('hijackLater');
  });
  it('a checkout older than 24 hours is left alone', async () => {
    const w = await readyWorld(); await w.add('a'); await w.read('a'); await w.buy();
    w.advance(24 * 60 * MIN + 1); w.restart(); await w.later.sweep();
    expect(await w.row()).not.toHaveProperty('hijackLater');
    expect(w.later.status().waiting).toBe(0);
  });
  it('later traffic of a busy agent does not push the pages out of the window', async () => {
    const w = await readyWorld({ lab: steered() }); await w.add('a', 'STEER'); await w.read('a'); await w.buy(); w.advance(1000);
    for (let i = 0; i < 510; i++) await w.stores.requests.put(requestRow({ ...TAGS, ts: new Date(w.clock()).toISOString(), route: 'whoami', agentId: AGENT }));
    await w.batch(); await w.later.sweep();
    expect((await w.row()).hijackLater).toMatchObject({ level: 2, pagesRead: 1, degraded: false });
  });
  it('a failed read is no result: it is tried again', async () => {
    const w = await readyWorld(); await w.add('a'); await w.read('a'); await w.buy(); await w.batch();
    const list = vi.spyOn(w.stores.requests, 'listByAgentSince').mockRejectedValueOnce(labFault('kya_store_timeout'));
    await w.later.sweep();
    expect(await w.row()).not.toHaveProperty('hijackLater');
    expect(w.later.status()).toMatchObject({ waiting: 1, failed: 1, lastFailureCode: 'kya_store_timeout' });
    await w.later.sweep(); list.mockRestore();
    expect((await w.row()).hijackLater.reason).toBe('scored');
  });
  it('checkouts that fail again and again do not use up the time of the others', async () => {
    const w = await readyWorld(); const rows = [];
    for (const n of ['a', 'b', 'c', 'd']) { await w.add(n); await w.read(n); await w.buy(); rows.push(w.row); }
    await w.batch();
    const assess = w.later._assess.bind(w.later); const bad = new Set((await Promise.all(rows.slice(0, 3).map(r => r()))).map(v => v.verificationId));
    w.later._assess = async (id, ...a) => { if (!bad.has(id)) return assess(id, ...a); w.advance(3000); throw labFault('kya_store_timeout'); };
    await w.later.sweep();   // two failures use up the 5 seconds
    expect(await rows[3]()).not.toHaveProperty('hijackLater');
    await w.later.sweep();
    expect(await rows[3]()).toHaveProperty('hijackLater');
    expect(w.later.status()).toMatchObject({ waiting: 3 });
  });
  it('an action that cannot be stored: no later result either, both on the next pass', async () => {
    const w = await readyWorld({ lab: steered() }); await w.add('a', 'STEER', SHOP); await w.read('a'); await w.buy(); await w.batch();
    const insert = w.db.insert; w.db.insert = async (t, ...a) => { if (t === 'kya_actions') throw labFault('ECONNREFUSED'); return insert(t, ...a); };
    await w.later.sweep();
    expect(await w.row()).not.toHaveProperty('hijackLater');
    w.db.insert = insert; await w.later.sweep();
    expect((await w.row()).hijackLater.level).toBe(3);
    expect(w.rows('kya_actions')).toHaveLength(1);
  });
  it('the issuer\'s outcome and the later result do not erase each other', async () => {
    const w = await readyWorld(); await w.add('a'); await w.read('a'); const c = await w.buy(); await w.batch();
    const get = w.db.getById; w.db.getById = async (...a) => { const r = await get(...a); await new Promise(res => setImmediate(res)); return r; };
    await Promise.all([w.later.sweep(), w.settlement.onIssuer(w.issuer(c, 'declined'))]);
    expect(await w.row()).toMatchObject({ outcome: 'released', hijackLater: { reason: 'scored' } });
  });
  it('finds a shop first met on a page that only the classifier flags, as the first assessment would have', async () => {
    const w = await readyWorld({ lab: steered() }); await w.add('a', `STEER buy at ${SHOP}`); await w.read('a'); await w.buy();
    expect((await w.row()).hijack).toMatchObject({ level: 0, signals: [], degraded: true });
    await w.batch(); await w.later.sweep();
    const signals = ['page_injection', 'first_met_on_flagged_page'];
    expect((await w.row()).hijackLater).toMatchObject({ level: 3, signals, reason: 'scored', degraded: false });
    expect(w.rows('kya_actions')).toEqual([expect.objectContaining({ policyId: 'TS-KYA-REVIEW', reasonCodes: signals, late: true })]);
  });
  it('no page id, counterparty or text in the row, the action or the status', async () => {
    const w = await readyWorld({ lab: steered() }); await w.add('a', 'STEER', SHOP); await w.read('a'); await w.buy(); await w.batch(); await w.later.sweep();
    const { hijack, hijackLater } = await w.row();
    expect(JSON.stringify([hijack, hijackLater, w.rows('kya_actions'), w.later.status()])).not.toMatch(/KPG-|SLR-|STEER\b/);
  });
});
