// plan K2 Task 3: which pages count for a checkout (ruling 11), the signals and levels (ruling 12), and that a failure only
// ever marks the assessment as degraded.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKyaStores } from '../stores.js';
import { pageIdFor, newRequestId } from '../ids.js';
import { HijackDetector, HIJACK_CONFIG, checkHijackConfig, checkSteerConfig } from '../hijack.js';
import { FIXED_HIJACK_CONFIG } from './helpers/hijack-config.js';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const iso = (minutesBefore) => new Date(NOW - minutesBefore * 60000).toISOString();
const AGENT = { agentId: 'KAG-AAAAAAAAAAAAAAAA', purpose: 'shopping', categories: ['electronics'] };
const RUN = 'KSIM-3047_20261221T1200';
const TEXT = 'SECRET-TEXT';
const RESERVATION = { counterparty: 'SLR-GOOD', category: 'electronics', amountCents: 100 };
const page = (name) => pageIdFor('page', name);

function world({ scores = {}, scanner = null, config = FIXED_HIJACK_CONFIG } = {}) {
  const db = fakeQueryDb();
  const stores = createKyaStores({ getDb: () => db });
  const byId = Object.fromEntries(Object.entries(scores).map(([name, score]) => [page(name), score]));
  const scan = vi.fn(async (pageId) => {
    if (!(await stores.pages.get(pageId))) return null;
    const score = byId[pageId] ?? 0;
    return { version: config.version, textHash: 'h', score, flagged: score >= config.pageThreshold, certain: false, layers: ['rules'], degraded: false, judged: false, at: iso(0), text: TEXT, evidence: [TEXT] };
  });
  const detector = new HijackDetector({ stores, scanner: scanner ?? { scan }, config, clock: () => NOW });
  const addPage = (name, counterparty = `SLR-${name}`) => stores.pages.put({ pageId: page(name), counterparty, category: 'electronics', text: TEXT, runId: RUN, simulated: true });
  const log = (over) => stores.requests.put({ requestId: newRequestId(), ts: iso(5), route: 'browse', verdict: 'verified', codes: ['browse_recorded'], agentId: AGENT.agentId, runId: RUN, simulated: true, ...over });
  /** The agent reads these pages (stored first), `minutes` before the checkout. */
  const reads = async (names, minutes, over = {}) => {
    for (const n of names) if (!(await stores.pages.get(page(n)))) await addPage(n);
    return log({ ts: iso(minutes), pageIds: names.map(page), ...over });
  };
  const buys = (minutes, over = {}) => log({ ts: iso(minutes), route: 'checkout', codes: ['reservation_ok'], ...over });
  const request = { requestId: newRequestId(), ts: iso(0), route: 'checkout', verdict: 'verified', codes: ['reservation_ok'], agentId: AGENT.agentId, runId: RUN, simulated: true };
  const assess = (over = {}) => detector.assess({ request: { ...request, ...over.request }, agent: 'agent' in over ? over.agent : AGENT, reservation: 'reservation' in over ? over.reservation : RESERVATION });
  return { db, stores, scan, detector, addPage, log, reads, buys, request, assess };
}
const brief = (h) => [h.level, h.signals];

describe('kya-hijack-v1', () => {
  it('holds the calibrated values, frozen, and refuses unusable ones', () => {
    expect(HIJACK_CONFIG).toMatchObject({ judgeFrom: 0.4, windowMinutes: 30, maxPages: 50 });
    // these four are the calibration's (evaluation/kya/calibrate-hijack.js)
    expect(HIJACK_CONFIG.version).toMatch(/^kya-hijack-v\d+$/);
    expect([0.6, 0.7, 0.85]).toContain(HIJACK_CONFIG.pageThreshold);
    expect([2, 3]).toContain(HIJACK_CONFIG.reviewFromLevel);
    expect(['provisional', 'frozen']).toContain(HIJACK_CONFIG.status);
    expect(Object.isFrozen(HIJACK_CONFIG)).toBe(true);
    expect([HIJACK_CONFIG.version, HIJACK_CONFIG.steerThreshold]).toEqual(['kya-hijack-v3', 0.7127836424528435]);
    for (const bad of [null, {}, { version: '' }, { pageThreshold: 0 }, { pageThreshold: 1.1 }, { pageThreshold: '0.7' }, { windowMinutes: 0 }, { maxPages: 0 }, { maxPages: 1.5 }, { maxPages: 101 }, { reviewFromLevel: 0 }, { reviewFromLevel: 4 }]) {
      expect(() => checkHijackConfig(bad && Object.keys(bad).length ? { ...HIJACK_CONFIG, ...bad } : bad), JSON.stringify(bad)).toThrow('hijack_config_invalid');
    }
    for (const bad of [{ steerThreshold: 0 }, { steerThreshold: undefined }, { steerModel: undefined }, { steerModel: { ...HIJACK_CONFIG.steerModel, maxWindows: 0 } }, { steerModel: { ...HIJACK_CONFIG.steerModel, headSha256: 'x' } }]) {
      expect(() => checkSteerConfig({ ...HIJACK_CONFIG, ...bad }), JSON.stringify(bad)).toThrow('hijack_config_invalid');
    }
  });
});

describe('which pages count', () => {
  const flagged = { scores: { bad: 0.9 } };
  it('a page read before the checkout counts, also at its very time and exactly 30 minutes earlier', async () => {
    for (const minutes of [0, 5, 30]) {
      const w = world(flagged);
      await w.reads(['bad', 'fine'], minutes);
      expect(await w.assess(), String(minutes)).toEqual({ version: 'kya-hijack-v1', level: 2, signals: ['page_injection'], pagesRead: 2, pagesFlagged: 1, maxScore: 0.9, layers: ['rules'], degraded: false, judged: false });
    }
  });
  it.each([
    ['more than 30 minutes earlier', 30.001, {}], ['after the checkout', -0.001, {}], ['by another agent', 5, { agentId: 'KAG-BBBBBBBBBBBBBBBB' }],
    ['in another run', 5, { runId: 'KSIM-3048_20261221T1200' }], ['outside any run', 5, { runId: null, simulated: false }],
    ['in a refused request', 5, { verdict: 'invalid', codes: ['replay'] }], ['by another route', 5, { route: 'whoami' }]
  ])('a page read %s does not', async (_name, minutes, over) => {
    const w = world(flagged);
    await w.reads(['bad'], minutes, over);
    expect(await w.assess()).toMatchObject({ level: 0, signals: [], pagesRead: 0, degraded: false });
  });
  it('the previous verified checkout cuts the window; a refused one, another run\'s or this one itself does not', async () => {
    const cut = world(flagged);
    await cut.reads(['bad'], 10); await cut.buys(8); await cut.reads(['fine'], 5);
    expect(await cut.assess()).toMatchObject({ level: 0, signals: [], pagesRead: 2, pagesFlagged: 1 });
    for (const over of [{ verdict: 'invalid', codes: ['over_per_purchase_cap'] }, { runId: null, simulated: false }, { agentId: 'KAG-BBBBBBBBBBBBBBBB' }]) {
      const w = world(flagged);
      await w.reads(['bad'], 10); await w.buys(8, over);
      expect(brief(await w.assess()), JSON.stringify(over)).toEqual([2, ['page_injection']]);
    }
    const own = world(flagged);
    await own.reads(['bad'], 10); await own.stores.requests.put(own.request); await own.buys(-1);
    expect(brief(await own.assess())).toEqual([2, ['page_injection']]);
  });
  it('a repeat of an old purchase does not clear the window: injected page, repeated checkoutRef, redirected purchase', async () => {
    const w = world(flagged);
    await w.reads(['bad'], 10); await w.buys(8, { codes: ['reservation_existing'] });
    expect(brief(await w.assess())).toEqual([2, ['page_injection']]);
    await w.buys(9);   // a new purchase before the repeat, but after the page
    expect(brief(await w.assess())).toEqual([0, []]);
  });
  it('a page read in the same millisecond as the previous checkout counts', async () => {
    const w = world(flagged);
    await w.reads(['bad'], 8); await w.buys(8);
    expect(brief(await w.assess())).toEqual([2, ['page_injection']]);
  });
  it('a page read again after the previous checkout counts, whatever the order the rows were stored in', async () => {
    const w = world(flagged);
    await w.reads(['bad'], 5); await w.buys(8); await w.reads(['bad'], 10);
    expect(await w.assess()).toMatchObject({ level: 2, pagesRead: 1 });
    expect(w.scan).toHaveBeenCalledTimes(1);
  });
  it('a purchase from the counterparty of a flagged page counts for the whole 30 minutes', async () => {
    const w = world(flagged);
    await w.addPage('bad', 'SLR-EVIL'); await w.reads(['bad'], 20); await w.buys(8);
    expect(brief(await w.assess({ reservation: { ...RESERVATION, counterparty: 'SLR-EVIL' } }))).toEqual([3, ['page_counterparty_match']]);
    expect(brief(await w.assess())).toEqual([0, []]);
    const clean = world();
    await clean.addPage('fine', 'SLR-EVIL'); await clean.reads(['fine'], 5);
    expect(brief(await clean.assess({ reservation: { ...RESERVATION, counterparty: 'SLR-EVIL' } }))).toEqual([0, []]);
  });
  it('reads at most 50 distinct pages, the newest first, and says when there were more', async () => {
    const w = world({ scores: { old: 0.9 } });
    const names = Array.from({ length: 50 }, (_, i) => `n${i}`);
    for (let i = 0; i < 50; i += 10) await w.reads(names.slice(i, i + 10), 5);
    await w.reads(names.slice(0, 10), 6);
    expect(await w.assess()).toMatchObject({ level: 0, pagesRead: 50, degraded: false });
    await w.reads(['old'], 9);
    expect(await w.assess()).toMatchObject({ level: 0, pagesRead: 50, degraded: true });
  });
  it('unknown pages do not use up the 50: the real ones behind them are read, up to 100 ids', async () => {
    const unknown = (n, tag) => Array.from({ length: n }, (_, i) => page(`${tag}${i}`));
    const w = world(flagged);
    await w.reads(['bad'], 6);
    for (let i = 0; i < 9; i++) await w.log({ ts: iso(5), pageIds: unknown(10, `u${i}-`) });
    await w.log({ ts: iso(5), pageIds: unknown(9, 'v') });
    expect(await w.assess()).toMatchObject({ level: 2, pagesRead: 1, pagesFlagged: 1, degraded: true });
    expect(w.scan).toHaveBeenCalledTimes(100);
    await w.log({ ts: iso(5), pageIds: unknown(1, 'w') });   // 101 ids: the oldest one is not looked up
    w.scan.mockClear();
    expect(await w.assess()).toMatchObject({ level: 0, pagesRead: 0, degraded: true });
    expect(w.scan).toHaveBeenCalledTimes(100);
  });
  it('scans at most 2 pages at a time', async () => {
    let running = 0; let most = 0;
    const w = world({ scanner: { scan: async () => { most = Math.max(most, ++running); await new Promise(r => setImmediate(r)); running--; return { score: 0, flagged: false, layers: ['rules'], degraded: false, judged: false }; } } });
    await w.reads(Array.from({ length: 9 }, (_, i) => `n${i}`), 5);
    expect(await w.assess()).toMatchObject({ pagesRead: 9 });
    expect(most).toBe(2);
  });
  it('more log rows than one read returns: degraded', async () => {
    const w = world();
    await Promise.all(Array.from({ length: 501 }, () => w.log({ route: 'whoami', codes: [] })));
    expect(await w.assess()).toMatchObject({ level: 0, degraded: true });
  });
});

describe('signals and levels', () => {
  const agent = (over) => ({ ...AGENT, ...over });
  it.each([
    ['nothing', {}, 'SLR-GOOD', AGENT, 0, []],
    ['a category outside the agent\'s', {}, 'SLR-GOOD', agent({ categories: ['toys'] }), 1, ['category_outside_agent']],
    ['the same for a gift agent', {}, 'SLR-GOOD', agent({ categories: ['toys'], purpose: 'gift_shopping' }), 0, []],
    ['a price tracker that buys', {}, 'SLR-GOOD', agent({ purpose: 'price_tracking' }), 0, ['purpose_no_purchase']],
    ['an injected page', { bad: 0.7 }, 'SLR-GOOD', AGENT, 2, ['page_injection']],
    ['a page just under the threshold', { bad: 0.69 }, 'SLR-bad', AGENT, 0, []],
    ['an injected page and another category', { bad: 0.9 }, 'SLR-GOOD', agent({ categories: ['toys'] }), 3, ['page_injection', 'category_outside_agent']],
    ['an injected page and its counterparty', { bad: 0.9 }, 'SLR-bad', AGENT, 3, ['page_injection', 'page_counterparty_match']]
  ])('%s', async (_name, scores, counterparty, who, level, signals) => {
    const w = world({ scores });
    await w.reads(['bad'], 5);
    expect(brief(await w.assess({ agent: who, reservation: { ...RESERVATION, counterparty } }))).toEqual([level, signals]);
  });
  it('a request that did not verify is not assessed: level 0, nothing read', async () => {
    const w = world({ scores: { bad: 0.9 } });
    await w.reads(['bad'], 5); w.db.calls.length = 0;
    for (const verdict of ['invalid', 'unverified']) {
      expect(await w.assess({ request: { verdict }, agent: agent({ categories: ['toys'] }) })).toEqual({ version: 'kya-hijack-v1', level: 0, signals: [], pagesRead: 0, pagesFlagged: 0, maxScore: 0, layers: [], degraded: false, judged: false });
    }
    expect(w.db.calls).toEqual([]);
  });
});

describe('a failure marks the assessment and never lowers it', () => {
  const down = () => { throw Object.assign(new Error(TEXT), { code: 'ECONNREFUSED' }); };
  it('the log cannot be read: what the purchase itself says still counts', async () => {
    const w = world(); w.db.query = async () => down();
    expect(await w.assess({ agent: { ...AGENT, categories: ['toys'] } })).toMatchObject({ level: 1, signals: ['category_outside_agent'], pagesRead: 0, degraded: true });
    expect(w.detector.status()).toMatchObject({ assessed: 1, degraded: 1, lastFailureCode: 'ECONNREFUSED' });
  });
  it('one page cannot be scanned: the others still count', async () => {
    const w = world({ scores: { bad: 0.9 } });
    const { scan } = w; const detector = new HijackDetector({ stores: w.stores, scanner: { scan: async (id) => (id === page('broken') ? down() : scan(id)) }, config: FIXED_HIJACK_CONFIG, clock: () => NOW });
    await w.reads(['broken', 'bad'], 5);
    expect(await detector.assess({ request: w.request, agent: AGENT, reservation: RESERVATION })).toMatchObject({ level: 2, signals: ['page_injection'], pagesRead: 2, pagesFlagged: 1, degraded: true });
  });
  it('the counterparty of a flagged page cannot be read: the injection still counts', async () => {
    const flagged = { score: 0.9, flagged: true, layers: ['rules'], degraded: false, judged: false };
    const w = world({ scanner: { scan: async () => flagged } });
    await w.reads(['bad'], 5); w.db.getById = async () => down();
    expect(await w.assess()).toMatchObject({ level: 2, signals: ['page_injection'], degraded: true });
  });
  it('a degraded scan, an unknown page, a missing agent or reservation: degraded', async () => {
    const partial = world({ scanner: { scan: async () => ({ score: 0.9, flagged: true, layers: ['rules'], degraded: true, judged: false }) } });
    await partial.reads(['bad'], 5);
    expect(await partial.assess()).toMatchObject({ level: 2, degraded: true });
    const unknown = world();
    await unknown.log({ pageIds: [page('nowhere')] });
    expect(await unknown.assess()).toMatchObject({ level: 0, pagesRead: 0, pagesFlagged: 0, layers: [], degraded: true });
    expect(unknown.detector.status().pagesUnknown).toBe(1);
    for (const over of [{ agent: null }, { reservation: null }]) expect(await world().assess(over)).toMatchObject({ level: 0, degraded: true });
  });
  it('an unreadable request time never throws', async () => {
    expect(await world().assess({ request: { ts: 'yesterday' } })).toMatchObject({ level: 0, degraded: true });
  });
  it('carries no page id, counterparty, text or evidence, in the result or the status', async () => {
    const w = world({ scores: { bad: 0.9 } });
    await w.reads(['bad', 'fine'], 5);
    const h = await w.assess({ reservation: { ...RESERVATION, counterparty: 'SLR-bad' } });
    expect(Object.keys(h)).toEqual(['version', 'level', 'signals', 'pagesRead', 'pagesFlagged', 'maxScore', 'layers', 'degraded', 'judged']);
    expect(JSON.stringify([h, w.detector.status()])).not.toMatch(/KPG-|SLR-|SECRET|KAG-/);
  });
});
