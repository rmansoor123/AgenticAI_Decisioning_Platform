// backend/services/kya/__tests__/helpers/steer-sim.js — hours of the scoring queue in a moment: the real scanner, a lab that a bad page
// spoils, and a clock that the lab moves. Good pages take 0.8 s each; a spoilt batch takes `failMs`.
import { textHashOf } from '../../page-scan.js';
import { fakeLab, labFault, page, steerWorld } from './steer-world.js';

const MIN = 60000;
/** `good`, `bad`: how many are queued at the start, the bad ones evenly among the others. `every`, `goodEvery`: minutes between new ones (0: none).
 *  -> good pages scored, the longest wait of one in minutes (null: some were not scored), batches, and pages that were put aside. */
export async function simulateQueue({ good, bad = 0, every = 0, goodEvery = 0, code = 'page_score_timeout', failMs = 180000, hours = 24 }) {
  const lab = fakeLab(); const w = steerWorld({ lab }); const end = w.clock() + hours * 60 * MIN;
  const queuedAt = new Map(); const bads = []; let waits = []; let aside = 0;
  const add = async (name, isBad) => {
    const text = `page ${name}`; await w.addPage(name, text);
    w.steer.look({ pageId: page(name), text }, textHashOf(text));
    if (isBad) bads.push({ pageId: page(name), text }); else queuedAt.set(page(name), w.clock());
  };
  const badIds = () => new Set(bads.map(b => b.pageId));
  w.steer.client = { pageScore: async (pages) => {
    const ids = badIds();
    if (pages.some(p => ids.has(p.id))) { w.advance(failMs); throw labFault(code); }
    w.advance(800 * pages.length);
    waits = waits.concat(pages.map(p => w.clock() - queuedAt.get(p.id)));
    return { modelId: lab.modelId, headSha256: lab.head, results: pages.map(({ id }) => ({ id, score: 0.1, windows: 1, truncated: false })) };
  } };
  const place = Math.floor(good / (bad || 1));
  for (let i = 0; i < good; i++) { await add(`g${i}`); if (bad && i % place === Math.floor(place / 2) && bads.length < bad) await add(`b${bads.length}`, true); }
  let nextBad = w.clock() + every * MIN; let nextGood = w.clock() + goodEvery * MIN; let nextLook = w.clock(); let batches = 0; let n = good;
  const fail = w.steer._fail.bind(w.steer); w.steer._fail = (...a) => { aside++; return fail(...a); };
  while (w.clock() < end && (every || goodEvery || waits.length < good)) {
    for (; every && nextBad <= w.clock(); nextBad += every * MIN) await add(`b${bads.length}`, true);
    for (; goodEvery && nextGood <= w.clock(); nextGood += goodEvery * MIN) await add(`g${n++}`);
    if (nextLook <= w.clock()) { for (const b of bads) if (!w.steer.isOpen(b.pageId)) w.steer.look(b, textHashOf(b.text)); nextLook = w.clock() + 10 * MIN; }   // their readers come back
    w.steer.tick();
    if (w.steer.batch) { await w.steer.batch; batches++; }
    w.advance(500);
    if (w.clock() < w.steer.retryAt) w.advance(w.steer.retryAt - w.clock());
  }
  return { good: n, scored: waits.length, longest: waits.length >= n ? Math.round(Math.max(...waits) / MIN) : null, longestScored: Math.round(Math.max(0, ...waits) / MIN), batches, aside };
}
