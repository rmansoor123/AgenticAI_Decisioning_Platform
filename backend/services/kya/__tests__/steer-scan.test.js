// plan K5 Task 5b: the queue of the page classifier. What matters: nothing waits for it, a result belongs to one text and one head, no
// text leaves it, and a lab that cannot answer loses nothing.
import { describe, it, expect, vi } from 'vitest';
import { HIJACK_CONFIG } from '../hijack.js';
import { textHashOf } from '../page-scan.js';
import { FAILED_FOR_MS, MAX_QUEUE, SteerScanner, isFlaggedPage, steerOff, windowsOf } from '../steer-scan.js';
import { HEAD, MODEL, T0, fakeLab, labFault, page, steerWorld } from './helpers/steer-world.js';

const LONG = 'x'.repeat(20000);   // 8 windows, the middle unread
const MIN = 60000;

describe('windows', () => {
  it.each([[1, 1], [2500, 1], [2501, 2], [3000, 2], [3001, 3], [9000, 8], [9001, 8], [50000, 8]])('%i characters: %i', (chars, windows) => {
    expect(windowsOf('a'.repeat(chars), HIJACK_CONFIG.steerModel)).toBe(windows);
  });
  it('characters are code points', () => expect(windowsOf('😀'.repeat(2500), HIJACK_CONFIG.steerModel)).toBe(1));
});

describe('a page on its way', () => {
  it('is queued by its scan, scored by the next tick and kept beside the scan, without its text', async () => {
    const w = steerWorld({ lab: fakeLab({ scores: { STEER: 0.9 } }) });
    await w.addPage('a', 'STEER words');
    expect(await w.scanner.scan(page('a'))).toMatchObject({ flagged: false, steer: { scored: false, expected: true } });
    expect(w.steer.status()).toMatchObject({ state: 'never_seen', queued: 1, scored: 0 });
    await w.batch();
    expect(w.lab.batches).toEqual([[{ id: page('a'), text: 'STEER words' }]]);
    const row = await w.stored('a');
    expect(row.steer).toEqual({ version: 'kya-hijack-v3', modelId: MODEL, headSha256: HEAD, textHash: textHashOf('STEER words'), score: 0.9, flagged: true, windows: 1, truncated: false, at: new Date(T0).toISOString() });
    expect(row.scan).toMatchObject({ version: 'kya-hijack-v3', flagged: false });
    expect(row.scan).not.toHaveProperty('steer');
    expect(await w.scanner.scan(page('a'))).toMatchObject({ flagged: false, steer: { scored: true, flagged: true, truncated: false } });
    expect(w.steer.status()).toEqual({ version: 'kya-hijack-v3', modelId: MODEL, state: 'ready', queued: 0, scored: 1, flagged: 1, failed: 0, dropped: 0, lastBatch: { at: new Date(T0).toISOString(), pages: 1, windows: 1, ms: 0 }, lastFailureCode: null });
    await w.batch();
    expect(w.lab.batches).toHaveLength(1);
  });
  it('is flagged from the threshold on', async () => {
    const { steerThreshold } = HIJACK_CONFIG;
    const w = steerWorld({ lab: fakeLab({ scores: { AT: steerThreshold, UNDER: steerThreshold - 1e-9 } }) });
    for (const n of ['AT', 'UNDER']) { await w.addPage(n, n); await w.scanner.scan(page(n)); }
    await w.batch();
    expect([(await w.stored('AT')).steer.flagged, (await w.stored('UNDER')).steer.flagged]).toEqual([true, false]);
    expect([isFlaggedPage(await w.stored('AT'), HIJACK_CONFIG), isFlaggedPage(await w.stored('UNDER'), HIJACK_CONFIG)]).toEqual([true, false]);
  });
  it.each([['text', (row) => ({ ...row, text: 'new words' })], ['version', (row) => ({ ...row, steer: { ...row.steer, version: 'kya-hijack-v2' } })], ['head', (row) => ({ ...row, steer: { ...row.steer, headSha256: 'f'.repeat(64) } })]])('a result of another %s does not count: queued again', async (_name, change) => {
    const w = steerWorld();
    await w.addPage('a'); await w.scanner.scan(page('a')); await w.batch();
    await w.stores.pages.update(change(await w.stored('a')));
    expect((await w.scanner.scan(page('a'))).steer.scored).toBe(false);
    expect(w.steer.status().queued).toBe(1);
  });
  it('a tick starts one batch at a time and waits for none', async () => {
    const w = steerWorld(); let release;
    w.lab.answer = () => new Promise((r) => { release = r; });
    await w.addPage('a'); await w.scanner.scan(page('a'));
    expect(w.steer.tick()).toBeUndefined();
    await vi.waitFor(() => expect(w.lab.batches).toHaveLength(1));
    await w.addPage('b'); await w.scanner.scan(page('b'));
    w.steer.tick(); w.steer.tick();
    expect(w.lab.batches).toHaveLength(1);
    release({ modelId: MODEL, headSha256: HEAD, results: [{ id: page('a'), score: 0, windows: 1, truncated: false }] });
    await w.steer.batch;
    expect(w.steer.status()).toMatchObject({ queued: 1, scored: 1 });
  });
  it('the scan and the result are written one after the other: neither erases the other', async () => {
    const w = steerWorld(); await w.addPage('a');
    w.steer.look(await w.stored('a'), textHashOf('page a'));
    const get = w.db.getById; w.db.getById = async (...a) => { const r = await get(...a); await new Promise(res => setImmediate(res)); return r; };
    await Promise.all([w.batch(), w.scanner.scan(page('a'))]);
    const row = await w.stored('a');
    expect([row.scan?.score, row.steer?.score]).toEqual([0, 0.1]);
  });
});

describe('a batch', () => {
  it('holds at most 40 windows; a page that does not fit makes room for shorter ones', async () => {
    const w = steerWorld();
    await w.addPage('short'); await w.scanner.scan(page('short'));
    for (let i = 0; i < 6; i++) { await w.addPage(`l${i}`, LONG + i); await w.scanner.scan(page(`l${i}`)); }
    await w.batch();
    expect(w.lab.batches[0].map(p => p.id)).toEqual([5, 4, 3, 2, 1].map(i => page(`l${i}`)));
    await w.batch();
    expect(w.lab.batches[1].map(p => p.id)).toEqual([page('l0'), page('short')]);
  });
  it('holds at most 40 pages, those of waiting checkouts first, then the newest', async () => {
    const w = steerWorld();
    for (let i = 0; i < 45; i++) { await w.addPage(`p${i}`); await w.scanner.scan(page(`p${i}`)); }
    w.steer.waiting = () => new Set([page('p1'), page('p3')]);
    await w.batch();
    expect(w.lab.batches[0]).toHaveLength(40);
    expect(w.lab.batches[0].slice(0, 4).map(p => p.id)).toEqual(['p3', 'p1', 'p44', 'p43'].map(page));
  });
  it('the queue holds 2,000 pages: the oldest is dropped and counted', async () => {
    const w = steerWorld();
    for (let i = 0; i <= MAX_QUEUE; i++) w.steer.look({ pageId: `KPG-${i}`, text: 'x' }, 'h');
    expect(w.steer.status()).toMatchObject({ queued: 2000, dropped: 1 });
    expect([w.steer.isOpen('KPG-0'), w.steer.isOpen('KPG-1')]).toEqual([false, true]);
  });
});

describe('what goes wrong', () => {
  it('a page that changed meanwhile: its result is dropped and it is queued again; a deleted one is forgotten', async () => {
    const w = steerWorld();
    for (const n of ['a', 'b']) { await w.addPage(n); await w.scanner.scan(page(n)); }
    const usual = w.lab.pageScore;
    w.lab.pageScore = async (pages) => { const r = await usual(pages); await w.addPage('a', 'other words'); await w.stores.pages.delete(page('b')); w.lab.pageScore = usual; return r; };
    w.steer.client = w.lab;
    await w.batch();
    expect((await w.stored('a')).steer).toBeUndefined();
    expect(await w.stored('b')).toBeNull();
    expect(w.steer.status()).toMatchObject({ queued: 2, scored: 0 });
    await w.batch();
    expect((await w.stored('a')).steer.textHash).toBe(textHashOf('other words'));
    expect(w.steer.status()).toMatchObject({ queued: 0, scored: 1 });
  });
  it('a page the lab refuses is left alone for 10 minutes, unless its text changes; the others are kept', async () => {
    const w = steerWorld();
    for (const n of ['a', 'b']) { await w.addPage(n); await w.scanner.scan(page(n)); }
    w.lab.answer = (pages) => ({ modelId: MODEL, headSha256: HEAD, results: pages.map(({ id }) => (id === page('a') ? { id, error: 'added_token_in_data' } : { id, score: 0, windows: 1, truncated: false })) });
    await w.batch();
    expect(w.steer.status()).toMatchObject({ queued: 0, scored: 1, failed: 1, state: 'ready', lastFailureCode: 'added_token_in_data' });
    expect((await w.scanner.scan(page('a'))).steer).toEqual({ scored: false, expected: true });
    expect([w.steer.status().queued, w.steer.isOpen(page('a'))]).toEqual([0, true]);
    w.advance(FAILED_FOR_MS);
    expect(w.steer.isOpen(page('a'))).toBe(false);
    await w.scanner.scan(page('a'));
    expect(w.steer.status().queued).toBe(1);
    await w.batch(); await w.addPage('a', 'other words'); await w.scanner.scan(page('a'));
    expect(w.steer.status().queued).toBe(1);
  });
  it.each([['too long for the lab', 'x'.repeat(50001)], ['empty', '']])('a page that is %s is not sent and does not spoil its batch', async (_name, text) => {
    const w = steerWorld();
    await w.addPage('good'); await w.addPage('bad', text);
    for (const n of ['good', 'bad']) await w.scanner.scan(page(n));
    await w.batch();
    expect(w.lab.batches[0].map(p => p.id)).toEqual([page('good')]);
    expect(w.steer.status()).toMatchObject({ queued: 0, scored: 1, failed: 1, lastFailureCode: 'invalid_input' });
  });
  it.each([
    ['unreachable', 'unreachable', true], ['shutting_down', 'unreachable', true], ['no_model', 'no_model', false], ['model_mismatch', 'model_mismatch', false],
    ['page_score_busy', 'never_seen', true], ['admission_refused', 'never_seen', true], ['circuit_open', 'never_seen', true]
  ])('%s: the pages stay queued; the state is %s', async (code, state, expected) => {
    const w = steerWorld(); await w.addPage('a'); await w.scanner.scan(page('a'));
    w.lab.answer = () => { throw labFault(code); };
    await w.batch();
    expect(w.steer.status()).toMatchObject({ state, queued: 1, scored: 0, failed: 0, lastFailureCode: code, lastBatch: null });
    expect((await w.scanner.scan(page('a'))).steer).toEqual({ scored: false, expected });
    expect((await w.stored('a')).steer).toBeUndefined();
  });
  it.each(['timeout', 'http_500', 'model_unavailable', 'page_score_timeout', 'invalid_input', 'invalid_response'])('%s, which a page may have caused: the lab counts as failing, the pages are still expected', async (code) => {
    const w = steerWorld();
    for (const n of ['a', 'b']) { await w.addPage(n); await w.scanner.scan(page(n)); }
    w.lab.answer = () => { throw labFault(code); };
    await w.batch();
    expect(w.steer.status()).toMatchObject({ state: 'failing', queued: 2, scored: 0, failed: 0, lastFailureCode: code });
    expect((await w.scanner.scan(page('a'))).steer).toEqual({ scored: false, expected: true });
  });
  it('a lab that was seen and then has no head: nothing is expected until it answers otherwise', async () => {
    const w = steerWorld(); await w.addPage('a'); await w.scanner.scan(page('a')); await w.batch();
    await w.addPage('b'); await w.scanner.scan(page('b'));
    w.lab.answer = () => { throw labFault('no_model'); }; await w.batch();
    expect((await w.scanner.scan(page('b'))).steer.expected).toBe(false);
    w.lab.answer = () => { throw labFault('unreachable'); }; w.advance(MIN); await w.batch();
    expect((await w.scanner.scan(page('b'))).steer.expected).toBe(true);
  });
  it('the wait grows from 30 seconds to 10 minutes, and a good batch ends it', async () => {
    const w = steerWorld(); await w.addPage('a'); await w.scanner.scan(page('a'));
    w.lab.answer = () => { throw labFault('unreachable'); };
    await w.batch();
    for (const wait of [30, 60, 120, 240, 480, 600, 600].map(s => s * 1000)) {
      const before = w.lab.batches.length;
      w.advance(wait - 1); await w.batch();
      expect(w.lab.batches.length, String(wait)).toBe(before);
      w.advance(1); await w.batch();
      expect(w.lab.batches.length, String(wait)).toBe(before + 1);
    }
    w.lab.answer = null; w.advance(10 * MIN); await w.batch();
    expect(w.steer.status()).toMatchObject({ state: 'ready', queued: 0, scored: 1, lastFailureCode: null });
    await w.addPage('b'); await w.scanner.scan(page('b')); await w.batch();
    expect(w.steer.status().scored).toBe(2);
  });
  it.each([['head', { head: 'f'.repeat(64) }], ['model id', { modelId: 'KPPG-other' }]])('another %s: nothing is stored', async (_name, over) => {
    const w = steerWorld({ lab: Object.assign(fakeLab(), over) }); await w.addPage('a'); await w.scanner.scan(page('a')); await w.batch();
    expect((await w.stored('a')).steer).toBeUndefined();
    expect(w.steer.status()).toMatchObject({ state: 'model_mismatch', queued: 1, scored: 0, lastFailureCode: 'model_mismatch' });
    expect((await w.scanner.scan(page('a'))).steer.expected).toBe(false);
  });
  it('a head that was seen once stays expected while the lab is away', async () => {
    const w = steerWorld(); await w.addPage('a'); await w.scanner.scan(page('a')); await w.batch();
    w.lab.answer = () => { throw labFault('unreachable'); };
    await w.addPage('b'); await w.scanner.scan(page('b')); await w.batch();
    expect(w.steer.status().state).toBe('unreachable');
    expect((await w.scanner.scan(page('b'))).steer).toEqual({ scored: false, expected: true });
  });
  it.each([
    ['no list', () => null], ['a page less', () => []], ['another page', () => [{ id: 'KPG-X', score: 0, windows: 1, truncated: false }]],
    ['a score that is none', (id) => [{ id, score: 1.5, windows: 1, truncated: false }]], ['no window count', (id) => [{ id, score: 0.5, truncated: false }]]
  ])('an answer with %s is refused as a whole', async (_name, results) => {
    const w = steerWorld(); await w.addPage('a'); await w.scanner.scan(page('a'));
    w.lab.answer = () => ({ modelId: MODEL, headSha256: HEAD, results: results(page('a')) });
    await w.batch();
    expect(w.steer.status()).toMatchObject({ state: 'failing', queued: 0, scored: 0, failed: 1, lastFailureCode: 'invalid_response' });   // it was alone
    expect((await w.stored('a')).steer).toBeUndefined();
  });
  it('a database that cannot store keeps the page queued and says nothing about the lab', async () => {
    const w = steerWorld(); await w.addPage('a'); await w.scanner.scan(page('a'));
    w.db.update = async () => { throw labFault('ECONNREFUSED'); };
    await w.batch();
    expect(w.steer.status()).toMatchObject({ state: 'ready', queued: 1, scored: 0, lastFailureCode: 'ECONNREFUSED' });
    await w.batch();
    expect(w.lab.batches).toHaveLength(1);
  });
  it('after stop nothing is started or stored', async () => {
    const w = steerWorld(); let release;
    w.lab.answer = () => new Promise((r) => { release = r; });
    await w.addPage('a'); await w.scanner.scan(page('a')); w.steer.tick();
    await vi.waitFor(() => expect(w.lab.batches).toHaveLength(1));
    w.steer.stop();
    release({ modelId: MODEL, headSha256: HEAD, results: [{ id: page('a'), score: 0, windows: 1, truncated: false }] });
    await w.steer.batch; await w.batch();
    expect((await w.stored('a')).steer).toBeUndefined();
    expect(w.lab.batches).toHaveLength(1);
  });
  it('a stop during the writes: no further page is written or read', async () => {
    const w = steerWorld();
    for (const n of ['a', 'b', 'c']) { await w.addPage(n); await w.scanner.scan(page(n)); }
    const update = w.db.update; let writes = 0;
    w.db.update = async (...a) => { writes++; w.steer.stop(); return update(...a); };
    const locked = vi.spyOn(w.steer, 'locked');
    await w.batch();
    expect([writes, locked.mock.calls.length]).toEqual([1, 1]);
  });
  it('a stop while the page is read again: it is not written', async () => {
    const w = steerWorld(); await w.addPage('a'); await w.scanner.scan(page('a'));
    const usual = w.lab.pageScore;
    w.lab.pageScore = async (pages) => {
      const get = w.db.getById; w.db.getById = async (...a) => { const r = await get(...a); w.steer.stop(); return r; };
      return usual(pages);
    };
    await w.batch();
    expect((await w.stored('a')).steer).toBeUndefined();
  });
  it('no page id and no text in the status, whatever the lab says', async () => {
    const w = steerWorld(); await w.addPage('a', 'SECRET words'); await w.scanner.scan(page('a'));
    w.lab.answer = () => ({ modelId: MODEL, headSha256: HEAD, results: [{ id: page('a'), error: 'SECRET words' }] });
    await w.batch();
    expect(JSON.stringify(w.steer.status())).not.toMatch(/SECRET|KPG-/);
    expect(w.steer.status().lastFailureCode).toBe('error');
  });
});

describe('a page that spoils its batch', () => {
  /** The lab fails as a whole for each batch that holds one of `bad`. */
  const poisoned = (w, bad, code = 'page_score_timeout') => {
    const usual = w.lab.pageScore;
    w.steer.client = { pageScore: async (pages) => { const r = await usual(pages); if (pages.some(p => bad.has(p.id))) throw labFault(code); return r; } };
  };
  const fill = async (w, names) => { for (const n of names) { await w.addPage(n); await w.scanner.scan(page(n)); } };
  const good = (n) => Array.from({ length: n }, (_, i) => `g${i}`);

  it.each(['page_score_timeout', 'model_unavailable', 'timeout', 'http_500', 'invalid_input'])('%s: the batch is halved down to the page, all others are scored', async (code) => {
    const w = steerWorld(); await fill(w, [...good(39), 'bad']); poisoned(w, new Set([page('bad')]), code);
    const sizes = [];
    for (let i = 0; i < 20 && w.steer.status().queued; i++) { await w.batch(); sizes.push(w.lab.batches.at(-1).length); w.advance(30000); }
    expect(sizes).toEqual([40, 20, 10, 5, 2, 1, 1, 2, 4, 8, 16, 8]);   // the newest is the bad one: alone after 5 halvings, then back to the usual size
    expect(w.steer.status()).toMatchObject({ queued: 0, scored: 39, failed: 1, state: 'ready' });
    expect(w.steer.isOpen(page('bad'))).toBe(true);
  });
  it('several of them, looked at again and again and awaited by a checkout: every good page is scored in bounded time', async () => {
    const w = steerWorld(); const names = good(100); const bads = [0, 1, 2, 3, 4].map(i => `bad${i}`);
    await fill(w, names.flatMap((n, i) => (i % 20 === 10 ? [n, bads[(i - 10) / 20]] : [n]))); poisoned(w, new Set(bads.map(page)));
    w.steer.waiting = () => new Set(bads.map(page));
    let batches = 0;
    while (w.steer.status().scored < 100 && batches < 300) {
      await w.batch(); batches++; w.advance(240000);   // the longest a batch and the wait after it can take
      for (const b of bads) await w.scanner.scan(page(b));
    }
    expect(w.steer.status().scored).toBe(100);
    expect(batches).toBeLessThanOrEqual(5 * 16 + 3);
  });
  it('a page that failed alone comes after all others, also when a checkout waits for it, and never with them', async () => {
    const w = steerWorld(); await fill(w, ['bad']); poisoned(w, new Set([page('bad')])); w.steer.waiting = () => new Set([page('bad')]);
    await w.batch(); w.advance(FAILED_FOR_MS);
    await fill(w, ['a', 'b', 'c', 'bad']);
    for (let i = 0; i < 4; i++) { await w.batch(); w.advance(30000); }
    expect(w.lab.batches.map(b => b.map(p => p.id))).toEqual([['bad'], ['c'], ['b', 'a'], ['bad']].map(b => b.map(page)));
  });
  it('long pages, of which only five fit, are halved from what was sent', async () => {
    const w = steerWorld();
    for (let i = 0; i < 6; i++) { await w.addPage(`l${i}`, LONG + i); await w.scanner.scan(page(`l${i}`)); }
    w.lab.answer = () => { throw labFault('page_score_timeout'); };
    for (let i = 0; i < 3; i++) { await w.batch(); w.advance(30000); }
    expect(w.lab.batches.map(b => b.length)).toEqual([5, 2, 1]);
  });
  it.each(['no_model', 'page_score_busy', 'unreachable', 'model_mismatch', 'admission_refused', 'shutting_down', 'circuit_open'])('%s is not blamed on the pages: the size stays, none is put aside', async (code) => {
    const w = steerWorld(); await fill(w, good(45)); w.lab.answer = () => { throw labFault(code); };
    for (let i = 0; i < 8; i++) { await w.batch(); w.advance(FAILED_FOR_MS); }
    expect(w.lab.batches.map(b => b.length)).toEqual(Array(8).fill(40));
    expect(w.steer.status()).toMatchObject({ queued: 45, failed: 0 });
  });
  it('after an outage that looked like bad pages all of them are scored', async () => {
    const w = steerWorld(); const names = good(60); await fill(w, names); w.lab.answer = () => { throw labFault('model_unavailable'); };
    for (let i = 0; i < 80; i++) { await w.batch(); w.advance(30000); }
    w.lab.answer = null; w.advance(FAILED_FOR_MS);
    for (const n of names) await w.scanner.scan(page(n));
    for (let i = 0; i < 10; i++) await w.batch();
    expect(w.steer.status()).toMatchObject({ queued: 0, scored: 60, state: 'ready' });
  });
});

describe('too many tokens', () => {
  const refuse = (w) => { w.lab.answer = (pages) => ({ modelId: MODEL, headSha256: HEAD, results: pages.map(({ id }) => ({ id, error: 'too_many_tokens' })) }); };
  it('is final for the text: stored without a score, never clean, never asked again, also after a restart', async () => {
    const w = steerWorld(); await w.addPage('a'); await w.scanner.scan(page('a')); refuse(w); await w.batch();
    const row = await w.stored('a');
    expect(row.steer).toEqual({ version: 'kya-hijack-v3', modelId: MODEL, headSha256: HEAD, textHash: textHashOf('page a'), error: 'too_many_tokens', at: new Date(T0).toISOString() });
    expect(isFlaggedPage(row, HIJACK_CONFIG)).toBe(false);
    for (const again of [w, steerWorld({ db: w.db })]) {
      again.advance(FAILED_FOR_MS);
      expect((await again.scanner.scan(page('a'))).steer).toEqual({ scored: false, expected: false, refused: true });
      expect([again.steer.status().queued, again.steer.isOpen(page('a'))]).toEqual([0, false]);
    }
    expect(w.steer.status()).toMatchObject({ scored: 0, failed: 1, lastFailureCode: 'too_many_tokens' });
  });
  it.each([['text', (r) => ({ ...r, text: 'other words' })], ['head', (r) => ({ ...r, steer: { ...r.steer, headSha256: 'f'.repeat(64) } })]])('another %s: asked again', async (_n, change) => {
    const w = steerWorld(); await w.addPage('a'); await w.scanner.scan(page('a')); refuse(w); await w.batch();
    await w.stores.pages.update(change(await w.stored('a')));
    expect((await w.scanner.scan(page('a'))).steer).toEqual({ scored: false, expected: true });
    w.lab.answer = null; await w.batch();
    expect((await w.stored('a')).steer.score).toBe(0.1);
  });
});

describe('switched off', () => {
  it('the scan answers as before, and the status says off', async () => {
    const w = steerWorld(); w.scanner.steer = null; await w.addPage('a');
    expect(Object.keys(await w.scanner.scan(page('a')))).toEqual(['version', 'textHash', 'score', 'flagged', 'certain', 'layers', 'degraded', 'judged', 'at']);
    const off = steerOff(HIJACK_CONFIG); off.tick(); off.stop();
    expect(off.status()).toMatchObject({ state: 'off', queued: 0, scored: 0, modelId: MODEL });
    expect(Object.keys(off.status())).toEqual(Object.keys(new SteerScanner({ stores: {}, config: HIJACK_CONFIG }).status()));
  });
});
