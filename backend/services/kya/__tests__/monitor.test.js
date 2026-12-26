// plan K1 Task 9 (ruling 16): the KYA ingestion consumes both private topics, writes nothing, checks request events against
// the log and rejects payloads outside the whitelists; the open status whitelist drops anything unknown.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKyaStores } from '../stores.js';
import { KyaStreamMonitor } from '../monitor.js';
import { registryEvent, KyaPublisher } from '../events.js';
import { ingressStatus } from '../ingress.js';
import { RedisNonceStore } from '../nonce-store.js';
import { RateLimiter } from '../rate-limit.js';
import { LiabilityService } from '../liability/service.js';
import { KyaVerifier } from '../verifier.js';
import * as view from '../status-view.js';
import { k3World } from './helpers/k3-world.js';
import { whitelist, componentStatus, MONITOR_STATUS_KEYS, VERIFIER_STATUS_KEYS } from '../status-view.js';
import { k2World } from './helpers/k2-world.js';
import { pageIdFor } from '../ids.js';

function streamingWith(messages) {
  const groups = {};
  return { groups, createConsumerGroup: (g, t) => (groups[t] = { poll: () => (messages[t] || []).splice(0).map(value => ({ value })) }) };
}
describe('KyaStreamMonitor', () => {
  it('matches request events to their rows, counts registry types, rejects unknown fields, writes nothing', async () => {
    const db = fakeQueryDb(); const stores = createKyaStores({ getDb: () => db });
    await stores.requests.put({ requestId: 'KRQ-AAAAAAAAAAAAAAAA', ts: '2026-12-21T12:00:00.000Z', route: 'whoami', verdict: 'verified', codes: [] });
    const streaming = streamingWith({
      'kya.requests': [{ v: 1, requestId: 'KRQ-AAAAAAAAAAAAAAAA', verdict: 'verified', codes: [] }, { v: 1, requestId: 'KRQ-BBBBBBBBBBBBBBBB', verdict: 'invalid', codes: ['replay'] }, { v: 1, requestId: 'KRQ-AAAAAAAAAAAAAAAA', principalId: 'BYR-X' }],
      'kya.registry': [registryEvent({ type: 'operator.applied', ts: '2026-12-21T12:00:00.000Z', operatorId: 'KOP-AAAAAAAAAAAAAAAA', status: 'pending', codes: [] }), { v: 1, type: 'operator.renamed' }]
    });
    const mon = new KyaStreamMonitor({ stores, streaming, log: () => {} });
    mon.groups = { requests: streaming.createConsumerGroup('g', 'kya.requests'), registry: streaming.createConsumerGroup('g', 'kya.registry') };
    const before = db.calls.filter(c => c.op === 'insert').length;
    await mon.tick();
    const s = mon.status();
    expect(s).toMatchObject({ requestEvents: 3, registryEvents: 2, matched: 1, unmatched: 1, rejected: 2, rejectedBy: { unknown_field: 1, unknown_type: 1 }, byType: { operator_applied: 1 } });
    expect(db.calls.filter(c => c.op === 'insert').length).toBe(before);
  });
});
describe('status whitelist', () => {
  it('drops unknown keys and non-code values; counts keep code-shaped keys only', () => {
    expect(whitelist({ enabled: true, reason: 'x y', keyId: 'abcd1234', secret: 's' }, { enabled: 'bool', reason: 'code' })).toEqual({ enabled: true });
    expect(componentStatus({}, { status: () => ({ handled: 1, codes: { replay: 2, 'BYR-X': 1 }, lastBuyer: 'BYR-A' }) }, VERIFIER_STATUS_KEYS)).toEqual({ handled: 1, codes: { replay: 2 } });
    expect(componentStatus({ enabled: false, reason: 'kafka_unavailable' }, null, MONITOR_STATUS_KEYS)).toEqual({ enabled: false, reason: 'kafka_unavailable' });
    expect(componentStatus({}, { status: () => { throw Object.assign(new Error('x'), { code: 'boom' }); } }, MONITOR_STATUS_KEYS)).toEqual({ statusError: 'dependency_error' });
  });
});

const ROW = { requestId: 'KRQ-AAAAAAAAAAAAAAAA', ts: '2026-12-21T12:00:00.000Z', route: 'whoami', verdict: 'verified', codes: [] };
const event = (over = {}) => ({ v: 1, requestId: ROW.requestId, verdict: 'verified', codes: [], ...over });
const applied = () => registryEvent({ type: 'operator.applied', ts: ROW.ts, operatorId: 'KOP-AAAAAAAAAAAAAAAA', status: 'pending', codes: [] });
/** A monitor whose groups are set by hand (no timer). `get` replaces the row lookup. */
function monitorOf({ requests = [], registry = [], get = async () => ROW, logs = [], groups = null, ...over } = {}) {
  const mon = new KyaStreamMonitor({ stores: { requests: { get } }, streaming: null, log: (m) => logs.push(m), ...over });
  const once = (values) => ({ poll: (_id, max) => values.splice(0, max).map(value => ({ value })) });
  mon.groups = groups ?? { requests: once(requests), registry: once(registry) };
  return mon;
}
const down = (code = 'kya_store_timeout') => { throw Object.assign(new Error('BYR-X detail'), { code }); };

describe('KyaStreamMonitor: failures and odd values', () => {
  it('one failing lookup is counted and the rest of the batch is still read', async () => {
    let n = 0; const logs = [];
    const mon = monitorOf({ requests: [event(), event(), event()], registry: [applied()], get: async () => (n++ < 2 ? down() : ROW), logs });
    await mon.tick();
    expect(mon.status()).toMatchObject({ received: 4, matched: 1, unmatched: 0, failed: 2, lastFailureCode: 'kya_store_timeout', byType: { operator_applied: 1 } });
    expect(logs).toEqual(['[kya] monitor failed: code=kya_store_timeout']);
  });
  it('a failure is logged once while it lasts, and again when it comes back after a clean tick', async () => {
    let broken = true; const logs = []; const waiting = [];
    const mon = monitorOf({ requests: waiting, get: async () => (broken ? down() : ROW), logs });
    const tick = async () => { waiting.push(event()); await mon.tick(); };
    await tick(); await tick();                       // still the same failure
    expect(logs).toHaveLength(1);
    broken = false; await tick();
    broken = true; await tick(); await tick();
    expect(logs).toEqual(Array(2).fill('[kya] monitor failed: code=kya_store_timeout'));
  });
  it('a failing topic does not keep the other one from being read; the poll failure still backs off', async () => {
    const mon = monitorOf({ groups: { requests: { poll: () => down('POLL_DOWN') }, registry: { poll: () => [{ value: applied() }] } } });
    await expect(mon.tick()).rejects.toThrow();
    expect(mon.status()).toMatchObject({ registryEvents: 1 });
  });
  it('an async poll, a poll without an answer and an empty message are all read', async () => {
    const mon = monitorOf({ groups: { requests: { poll: async () => [{ value: event() }, null] }, registry: { poll: () => null } } });
    await mon.tick();
    expect(mon.status()).toMatchObject({ matched: 1, rejected: 1, rejectedBy: { unknown_field: 1 } });
  });
  it('only a well-formed event is looked up: a listed key with a foreign value is rejected, and nothing of it is kept', async () => {
    const get = vi.fn(async () => ROW);
    const mon = monitorOf({
      get, requests: [event({ requestId: [ROW.requestId] }), event({ verdict: undefined }), event({ operatorId: 'BYR-X' }), event({ codes: ['BYR-X'] }), event({ codes: 'replay' }), event({ v: 2 }), 'text', [], null],
      registry: [{ ...applied(), operatorId: 'BYR-X' }, null, { v: 1, type: ['operator.applied'] }]
    });
    await mon.tick();
    expect(get).not.toHaveBeenCalled();
    const s = mon.status();
    expect(s).toMatchObject({ received: 12, matched: 0, unmatched: 0, rejected: 12, byType: {}, failed: 0 });
    expect(JSON.stringify(s)).not.toContain('BYR');
  });
  it('everything the publisher sends is accepted', async () => {
    const sent = { 'kya.requests': [], 'kya.registry': [] };
    const p = new KyaPublisher({ getStreaming: () => ({ produce: async (t, _k, v) => { sent[t].push(JSON.parse(JSON.stringify(v))); } }) });
    p.publishRequest(event({ operatorId: null, agentId: 'KAG-AAAAAAAAAAAAAAAA', ts: ROW.ts, route: 'checkout', amountCents: 5, currency: 'EUR', runId: null, simulated: false }));
    p.publishRegistry(applied());
    await vi.waitFor(() => expect(p.status().published).toBe(2));
    const mon = monitorOf({ requests: sent['kya.requests'], registry: sent['kya.registry'] });
    await mon.tick();
    expect(mon.status()).toMatchObject({ matched: 1, rejected: 0, byType: { operator_applied: 1 } });
  });
  it('a stored verdict that differs is unmatched', async () => {
    const mon = monitorOf({ requests: [event({ verdict: 'invalid' })] });
    await mon.tick();
    expect(mon.status()).toMatchObject({ matched: 0, unmatched: 1 });
  });
});

describe('KyaStreamMonitor: the loop', () => {
  const streaming = (poll) => ({ createConsumerGroup: () => ({ poll }) });
  it('goes on after failures (backing off), also when the log sink throws, and stops for good', async () => {
    let polls = 0;
    const mon = new KyaStreamMonitor({ stores: {}, streaming: streaming(() => { polls++; return down('POLL_DOWN'); }), intervalMs: 1, log: () => { throw new Error('log down'); } });
    mon.start(); mon.start();
    await vi.waitFor(() => expect(polls).toBeGreaterThan(4));
    expect(mon.backoffMs).toBeGreaterThan(1);
    expect(mon.status()).toMatchObject({ enabled: true, reason: null, consumerReady: false, lastFailureCode: 'POLL_DOWN' });
    await mon.stop(); await mon.stop();
    const after = polls;
    await new Promise(r => setTimeout(r, 30));
    expect(polls).toBe(after);
    expect(mon.status()).toMatchObject({ enabled: false, reason: 'stopped' });
  });
  it('a full batch is followed at once, so a burst does not pile up', async () => {
    const waiting = Array.from({ length: 10 }, () => event());
    const mon = new KyaStreamMonitor({ stores: { requests: { get: async () => ROW } }, streaming: { createConsumerGroup: (_g, t) => ({ poll: (_id, max) => (t === 'kya.requests' ? waiting.splice(0, max) : []).map(value => ({ value })) }) }, batch: 2, intervalMs: 100, log: () => {} });
    vi.useFakeTimers();
    try {
      mon.start();
      await vi.advanceTimersByTimeAsync(99);
      expect(mon.status().matched).toBe(0);
      await vi.advanceTimersByTimeAsync(50);   // 5 batches in less than a second interval
      expect(mon.status().matched).toBe(10);
      await mon.stop();
    } finally { vi.useRealTimers(); }
  });
  it('stop waits for the lookup in progress, not for the rest of the batch', async () => {
    let release; const get = vi.fn(() => new Promise(r => { release = () => r(ROW); }));
    const values = [event(), event(), event()];
    const mon = new KyaStreamMonitor({ stores: { requests: { get } }, streaming: streaming(() => values.splice(0).map(value => ({ value }))), intervalMs: 1, log: () => {} });
    mon.start();
    await vi.waitFor(() => expect(get).toHaveBeenCalled());
    const stopped = mon.stop();
    release();
    await stopped;
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('KyaStreamMonitor: verification and settlement (plan K2 Task 4)', () => {
  const PAGES = [pageIdFor('a')];
  const checkoutRow = { ...ROW, route: 'checkout', codes: ['reservation_ok'] };
  const parts = (over = {}) => ({ verification: { ingest: vi.fn(async () => ({ status: 'written' })), scanPages: vi.fn(async () => {}), sweep: vi.fn(async () => {}), ...over.verification }, settlement: { onIssuer: vi.fn(async () => 'settled'), failed: vi.fn(), retry: vi.fn(async () => {}), sweep: vi.fn(async () => {}), ...over.settlement } });
  const K1 = ({ received, requestEvents, registryEvents, matched, unmatched, rejected, failed, lastEventAt, lastFailureCode }) => ({ received, requestEvents, registryEvents, matched, unmatched, rejected, failed, lastEventAt, lastFailureCode });
  const once = (values) => ({ poll: (_id, max) => values.splice(0, max).map(value => ({ value })) });

  it('a matched checkout is verified, a matched browse has its pages scanned; the route is the row\'s, not the event\'s', async () => {
    const rows = { 'KRQ-AAAAAAAAAAAAAAAA': checkoutRow, 'KRQ-BBBBBBBBBBBBBBBB': { ...ROW, route: 'browse', pageIds: PAGES }, 'KRQ-CCCCCCCCCCCCCCCC': ROW };
    const p = parts();
    const e = Object.keys(rows).map(requestId => event({ requestId, route: 'checkout' }));
    await monitorOf({ requests: [...e, event({ verdict: 'invalid' }), event({ requestId: 'KRQ-DDDDDDDDDDDDDDDD' })], get: async (id) => rows[id] ?? null, clock: () => 0, ...p }).tick();
    expect(p.verification.ingest.mock.calls).toEqual([['KRQ-AAAAAAAAAAAAAAAA', { event: e[0] }]]);
    expect(p.verification.scanPages.mock.calls.map(c => c[0])).toEqual([PAGES]);
  });
  it('the K1 counts are the same with and without them, also when every part of K2 fails', async () => {
    const bad = async () => down('ECONNREFUSED');
    const broken = parts({ verification: { ingest: bad, scanPages: bad, sweep: bad }, settlement: { onIssuer: bad, retry: bad, sweep: bad } });
    const run = async (extra) => {
      const mon = monitorOf({ requests: [event(), event({ verdict: 'invalid' }), null], registry: [applied()], get: async () => checkoutRow, clock: () => 5, ...extra });
      if (extra.settlement) mon.groups.issuer = once([{ checkoutId: 'x' }]);
      expect(await mon.tick()).toBe(false);
      return mon.status();
    };
    const alone = await run({});
    expect(await run(parts())).toEqual(alone);
    expect(await run(broken)).toEqual(alone);
    expect(K1(alone)).toMatchObject({ received: 4, matched: 1, unmatched: 1, rejected: 1, failed: 0, lastFailureCode: null });
  });
  it('issuer events are read only with a settlement, in the group of the monitor; that topic failing stops nothing', async () => {
    const topics = []; const polls = { 'payments.issuer': () => down('POLL_DOWN'), 'kya.requests': () => [], 'kya.registry': () => [{ value: applied() }] };
    const streaming = { createConsumerGroup: (g, t) => { topics.push(`${g}:${t}`); return { poll: () => polls[t]() }; } };
    const started = async (extra) => { const mon = new KyaStreamMonitor({ stores: {}, streaming, log: () => {}, ...extra }); mon.start(); await mon.stop(); mon.stopping = false; return mon; };
    await started({});
    expect(topics.splice(0)).toEqual(['kya-ingestion:kya.requests', 'kya-ingestion:kya.registry']);
    const p = parts(); const mon = await started({ settlement: p.settlement });
    expect(topics).toEqual(['kya-ingestion:kya.requests', 'kya-ingestion:kya.registry', 'kya-ingestion:payments.issuer']);
    await mon.tick();
    expect(mon.status()).toMatchObject({ registryEvents: 1, failed: 0 });
    expect(p.settlement.failed).toHaveBeenCalledTimes(1);
    polls['payments.issuer'] = () => [{ value: { checkoutId: 'x' } }, null];
    await mon.tick();
    expect(p.settlement.onIssuer.mock.calls).toEqual([[{ checkoutId: 'x' }], [undefined]]);
    const noTopic = { createConsumerGroup: (g, t) => (t === 'payments.issuer' ? down('NO_TOPIC') : { poll: () => [] }) };
    const without = new KyaStreamMonitor({ stores: {}, streaming: noTopic, settlement: p.settlement, log: () => {} });
    without.start();
    expect(without.status().enabled).toBe(true);
    await without.tick(); await without.stop();
    expect(p.settlement.failed).toHaveBeenCalledTimes(2);
  });
  it('checkouts come before the scans of the whole batch, which are one call; the settlement retries on every tick', async () => {
    const other = pageIdFor('b'); const order = []; const p = parts();
    p.verification.ingest = async () => { order.push('ingest'); }; p.verification.scanPages = async (ids, { stopped }) => { order.push(['scan', ids, stopped()]); };
    const rows = { 'KRQ-AAAAAAAAAAAAAAAA': { ...ROW, route: 'browse', pageIds: PAGES }, 'KRQ-BBBBBBBBBBBBBBBB': { ...ROW, route: 'browse', pageIds: [other, ...PAGES] }, 'KRQ-CCCCCCCCCCCCCCCC': checkoutRow };
    const mon = monitorOf({ requests: Object.keys(rows).map(requestId => event({ requestId })), get: async (id) => rows[id], ...p });
    await mon.tick(); await mon.tick();
    expect(order).toEqual(['ingest', ['scan', [...PAGES, other], false]]);
    expect(p.settlement.retry).toHaveBeenCalledTimes(2);
  });
  it('the page classifier is told to go on after the scans of a tick, and to stop; the later assessments follow the sweeps', async () => {
    const order = []; const p = parts(); let now = 0;
    p.verification.scanPages = async () => { order.push('scan'); }; p.verification.sweepLater = async () => { order.push('later'); }; p.settlement.sweep = async () => { order.push('settlement'); };
    const steer = { tick: vi.fn(() => { order.push('steer'); }), stop: vi.fn() };
    const mon = monitorOf({ requests: [event({})], get: async () => ({ ...ROW, route: 'browse', pageIds: PAGES }), ...p });
    Object.assign(mon, { steer, clock: () => now });
    await mon.tick(); now = 30000; await mon.tick();
    expect(order).toEqual(['scan', 'steer', 'steer', 'settlement', 'later']);
    await mon.stop();
    expect(steer.stop).toHaveBeenCalledOnce();
  });
  it('51 refused checkouts in batches of 50 all keep their signed amount, also when a sweep is due', async () => {
    for (const age of [0, 30000]) {
      const w = k2World({ slow: false }); const mandateId = await w.addMandate({ per: 100 }); const events = [];
      const mon = new KyaStreamMonitor({ stores: w.stores, streaming: null, verification: w.verification, clock: w.clock, log: () => {} });
      mon.groups = { requests: once(events), registry: once([]) };
      if (age) await mon.tick();
      for (let i = 0; i < 51; i++) events.push((await w.checkout({ mandateId, amountCents: 101 + i })).event);
      w.advance(age);
      expect(await mon.tick()).toBe(true); await mon.tick();
      expect(w.rows('kya_verifications').map(v => v.amountCents).sort((a, b) => a - b)).toEqual(Array.from({ length: 51 }, (_, i) => 101 + i));
      expect(w.verification.status()).toMatchObject({ swept: 0, sweeps: age ? 1 : 0 });
    }
  });
  it.each([['the verification update fails once', 'update', 'kya_verifications', false], ['the database is down for one tick', 'getById', 'kya_verifications', false], ['... and the event is delivered again', 'getById', 'kya_verifications', true]])('%s: completed on the next tick, released once', async (_name, method, table, redelivered) => {
    const w = k2World(); const mandateId = await w.addMandate();
    const c = await w.checkout({ mandateId, amountCents: 400 }); await w.verification.ingest(c.requestId);
    const settle = vi.spyOn(w.mandates, 'settle'); const issuer = [{ value: w.issuer(c, 'declined') }];
    const mon = new KyaStreamMonitor({ stores: w.stores, streaming: null, verification: w.verification, settlement: w.settlement, clock: w.clock, log: () => {} });
    mon.groups = { requests: { poll: async () => [] }, registry: { poll: async () => [] }, issuer: { poll: async () => issuer.splice(0) } };
    const real = w.db[method]; w.db[method] = async (t, ...a) => { if (t === table) throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); return real(t, ...a); };
    await mon.tick(); w.db[method] = real;
    expect(w.settlement.status()).toMatchObject({ failed: 1, retryPending: 1 });
    if (redelivered) issuer.push({ value: w.issuer(c, 'declined') });
    await mon.tick(); await mon.tick();
    const mandate = await w.stores.mandates.get(mandateId); const row = await w.verification.byRequest(c.requestId);
    expect([mandate.spentCents, mandate.reservations[c.row.reservationId].state, row.outcome]).toEqual([0, 'released', 'released']);
    expect(w.settlement.status()).toMatchObject({ failed: 1, retryPending: 0 });
    const results = await Promise.all(settle.mock.results.map(r => r.value));
    expect(results.filter(r => (r?.status ?? r) === 'released')).toHaveLength(1);
  });
  it('the settlement status says whether the issuer consumer is connected', () => {
    const { settlement } = k2World(); const group = { poll: () => [] };
    const mon = new KyaStreamMonitor({ stores: {}, streaming: { createConsumerGroup: () => group }, settlement, log: () => {} });
    expect(settlement.status().issuerReady).toBe(false);
    mon.start(); expect(settlement.status().issuerReady).toBe(false);
    group._kafkaConsumer = {}; expect(settlement.status().issuerReady).toBe(true);
    return mon.stop();
  });
  it('sweeps one interval after the start and then every 30 s, after the events, also when a poll fails', async () => {
    let now = 1000; const p = parts(); const order = [];
    p.verification.ingest = async () => { order.push('ingest'); }; p.verification.sweep = async () => { order.push('sweep'); };
    const values = [event()]; let broken = false;
    const mon = monitorOf({ groups: { requests: { poll: () => (broken ? down('POLL_DOWN') : values.splice(0).map(value => ({ value }))) }, registry: once([]) }, get: async () => checkoutRow, clock: () => now, ...p });
    await mon.tick(); now += 29999; await mon.tick();
    expect(order).toEqual(['ingest']);
    now += 1; await mon.tick();
    now += 30000; broken = true;
    await expect(mon.tick()).rejects.toMatchObject({ code: 'POLL_DOWN' });
    expect(order).toEqual(['ingest', 'sweep', 'sweep']);
    expect(p.settlement.sweep).toHaveBeenCalledTimes(2);
  });
  it('a stop during a batch ends after the checkout in progress; the sweep is told to stop as well', async () => {
    let release; const p = parts(); let seen;
    p.verification.ingest = vi.fn(() => new Promise((r) => { release = r; }));
    const mon = monitorOf({ requests: [event(), event()], get: async () => checkoutRow, ...p });
    const tick = mon.tick();
    await vi.waitFor(() => expect(p.verification.ingest).toHaveBeenCalled());
    const stopped = mon.stop(); release(); await stopped;
    expect(await tick).toBe(false);
    expect(p.verification.ingest).toHaveBeenCalledTimes(1);
    expect(p.verification.sweep).not.toHaveBeenCalled();
    const next = monitorOf({ ...p }); next.sweptAt = 0; p.verification.sweep = async ({ stopped: s }) => { seen = [s()]; next.stopping = true; seen.push(s()); };
    await next.tick();
    expect(seen).toEqual([false, true]);
  });
});

describe('the open status', () => {
  const LISTS = Object.entries(view).filter(([k]) => k.endsWith('_STATUS_KEYS'));
  const throwing = (code) => ({ status: () => { throw Object.assign(new Error('x'), { code }); } });
  it('a component whose status() fails says so, whichever it is; the message or a non-code is not repeated', () => {
    expect(LISTS).toHaveLength(15);
    for (const [name, keys] of LISTS) {
      expect(componentStatus({ enabled: true, reason: null }, throwing('boom'), keys), name).toMatchObject({ statusError: 'dependency_error' });
      expect(componentStatus({ enabled: true, reason: null }, throwing('BYR-X secret'), keys), name).toMatchObject({ statusError: 'dependency_error' });
    }
    expect(componentStatus({}, {}, VERIFIER_STATUS_KEYS)).toEqual({ statusError: 'dependency_error' });
  });
  it('every key a component really reports is listed', async () => {
    const k3 = await k3World();
    const limits = { key: { limit: 1, windowSec: 1 }, ip: { limit: 1, windowSec: 1 }, apply: { limit: 1, windowSec: 1 } };
    const real = [
      [new KyaVerifier({}).status(), view.VERIFIER_STATUS_KEYS], [new RedisNonceStore({}).status(), view.NONCE_STATUS_KEYS], [new RateLimiter({ limits }).status(), view.RATE_STATUS_KEYS],
      [new KyaPublisher().status(), view.PUBLISHER_STATUS_KEYS], [new KyaStreamMonitor({}).status(), view.MONITOR_STATUS_KEYS], [{ enabled: true, reason: null, ...ingressStatus() }, view.INGRESS_STATUS_KEYS],
      [k2World().verification.status(), view.VERIFICATION_STATUS_KEYS], [k2World().settlement.status(), view.SETTLEMENT_STATUS_KEYS],
      [{ enabled: true, reason: null, ...k3.observer.status() }, view.INTELLIGENCE_STATUS_KEYS], [k3.reputation.status(), view.REPUTATION_STATUS_KEYS], [{ ...k3.k3.farms.status(), lastTickAt: '2026-12-24T12:00:00.000Z' }, view.FARM_STATUS_KEYS],
      [{ enabled: true, reason: null, ...new LiabilityService({}).status(), lastFailureCode: 'kya_store_timeout' }, view.LIABILITY_STATUS_KEYS]
    ];
    for (const [status, keys] of real) expect(Object.keys(whitelist(status, keys)).sort()).toEqual(Object.keys(status).sort());
    expect(whitelist({ dropped: 3 }, view.PUBLISHER_STATUS_KEYS)).toEqual({ dropped: 3 });
    expect(componentStatus({ enabled: false, reason: 'disabled_by_env' }, { status: ingressStatus }, view.INGRESS_STATUS_KEYS)).toEqual({ enabled: false, reason: 'disabled_by_env', bodyRefused: expect.any(Number) });
  });
  it('inherited keys, wrong kinds and a missing component show nothing of theirs', () => {
    expect(whitelist(Object.create({ enabled: true }), view.CORE_STATUS_KEYS)).toEqual({});
    expect(whitelist('text', view.CORE_STATUS_KEYS)).toEqual({});
    expect(whitelist({ handled: '5', verified: NaN, codes: ['BYR-X'], verifyMs: { p50: 'BYR-X', other: 1 } }, VERIFIER_STATUS_KEYS)).toEqual({ verifyMs: { p50: null } });
    expect(componentStatus(null, null, MONITOR_STATUS_KEYS)).toEqual({ enabled: false, reason: 'not_started' });
  });
});
