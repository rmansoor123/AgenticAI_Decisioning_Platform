// backend/services/kya/steer-scan.js — the page classifier of the safety lab, in the background (plan K5 Task 5). A scan that finds a
// page without a result queues its id; the monitor's tick starts one batch at a time and waits for none. The result stands on the page
// row beside `scan` and belongs to one text, one config version and one head. The lab gets the text of the row as it is; no text, page id
// or message of an error leaves this file any other way. The queue is in memory: after a restart a page is queued when it is next looked at.
// State of the queue, all in memory. `lanes`: where the next batch comes from: `newest` and `oldest` (the two ends, in turn), `doubted`,
// `failed` (put aside before). Per lane: `size`, most pages of its next batch: halved by a failure that pages may cause, doubled by a result.
//   spoilt  the pages of its smallest failed batch, one of which is bad; a page leaves it when it is scored, put aside or in doubt
//   lost    how often this lane met `unreachable` since its last result. The first one of a batch of several pages halves nothing
// good      batches with a result since the start; never reset
// written   the same, counted once their scores are on the rows: whoever looks for new scores (later-assessment.js) compares this one
// doubt     on a queued page: `good` when it failed alone and the machine may be the cause. When `good` has grown it is asked again, alone or with
//           other such pages; a second failure alone puts it aside (`failedPages`, 10 minutes). It goes when the page leaves the queue
import { textHashOf } from './page-scan.js';
import { safeErrorCode } from './constants.js';
import { createKeyedLock } from './keyed-lock.js';

/** The lab's time for a batch goes by windows, not by pages. */
export const MAX_BATCH_WINDOWS = 40;
export const MAX_BATCH_PAGES = 40;
export const MAX_QUEUE = 2000;
/** A page that cannot be scored is left alone for this long, unless its text changes. */
export const FAILED_FOR_MS = 10 * 60000;
/** The wait after a batch that got no answer doubles from the first to the second. After one that a page may have spoilt it stays the first. */
export const RETRY_MIN_MS = 30000;
export const RETRY_MAX_MS = 10 * 60000;
/** The lab refuses a whole batch for one page that is longer, or empty. */
const MAX_PAGE_CHARS = 50000;
/** The lab has no head, or another one: nothing is on its way. */
const NO_HEAD = Object.freeze(['no_model', 'model_mismatch']);
const GONE = Object.freeze(['unreachable', 'shutting_down']);
/** The lab is there and did not start the batch. */
const NOT_NOW = Object.freeze(['page_score_busy', 'admission_refused']);
/** Failures of a batch that its pages did not cause. After any other one the next batch is half as large, until the page is found. */
const NOT_THE_PAGES = new Set([...NO_HEAD, 'page_score_busy', 'shutting_down', 'circuit_open']);
/** The page (its prompt takes too much memory, or it crashed the lab) or the machine: a page is blamed only when it fails alone again after
 *  another one was scored. The wait grows, because a machine without memory, or a lab that is off, must not be asked all the time. */
const MAYBE_A_PAGE = new Set(['admission_refused', 'unreachable']);
/** So long without a scored batch, the lab counts as not answering whatever it says. */
const SILENT_MS = 30 * 60000;
/** Of the places in a batch one in four goes to a page that no checkout waits for. */
const OTHERS_EVERY = 4;
/** One turn in four goes to pages that failed before: one may have been blamed by mistake. After a turn that failed again, by what
 *  pages may cause, they have none for an hour, because really bad ones would take the time of the others. */
const FAILED_EVERY = 4;
const FAILED_REST_MS = 60 * 60000;
/** A page code that is final for this text and head. It is stored on the row, so that no restart asks again. */
const FINAL = 'too_many_tokens';
const fault = (code) => Object.assign(new Error(code), { code });
const charsOf = (text) => { let n = 0; for (const _ of text) n++; return n; };   // code points, as the lab counts

/** How many windows the lab reads of a text (page_windows in safety_lab/page_probe.py). */
export function windowsOf(text, { wholeChars, windowChars, windowStep, maxWindows }) {
  const chars = charsOf(text);
  return chars <= wholeChars ? 1 : Math.min(maxWindows, Math.ceil((chars - windowChars) / windowStep) + 1);
}
/** What is stored about this text, version and head, else null: a result, or the code of a final refusal. */
function storedOf(page, textHash, { version, steerModel }) {
  const s = page?.steer;
  return s && s.textHash === textHash && s.version === version && s.headSha256 === steerModel.headSha256 && (Number.isFinite(s.score) || s.error === FINAL) ? s : null;
}
/** The page's stored result when it is one of this text, version and head, else null. */
export function steerOf(page, textHash, config) {
  const s = storedOf(page, textHash, config);
  return s && !s.error ? s : null;
}
/** Whether a stored, still valid result of either kind flags the page. */
export function isFlaggedPage(page, config) {
  if (typeof page?.text !== 'string') return false;
  const textHash = textHashOf(page.text);
  const { scan } = page;
  return (scan?.version === config.version && scan.textHash === textHash && scan.score >= config.pageThreshold)
    || (steerOf(page, textHash, config)?.score >= config.steerThreshold);
}

const statusOf = ({ version, steerModel }, state, { queued = 0, scored = 0, flagged = 0, failed = 0, dropped = 0, lastBatch = null, lastFailureCode = null } = {}) => (
  { version, modelId: steerModel.modelId, state, queued, scored, flagged, failed, dropped, lastBatch, lastFailureCode });
/** In place of the scanner when it is switched off (KYA_STEER_CLASSIFIER=false). */
export const steerOff = (config) => Object.freeze({ status: () => statusOf(config, 'off'), tick() {}, stop() {} });

export class SteerScanner {
  /** `client`: { pageScore([{ id, text }]) } (safety-lab-client.js). `waiting`: the page ids that a later assessment waits for. */
  constructor({ stores, client, config, clock = Date.now }) {
    Object.assign(this, { pages: stores.pages, client, config, clock });
    this.stats = { scored: 0, flagged: 0, failed: 0, dropped: 0, lastBatch: null, lastFailureCode: null };
    this.state = 'never_seen';   // no answer yet
    this.headSeen = false;       // the lab had the config's head at least once since the start
    this.queue = new Map();      // page id -> { windows, doubt }, the newest last; a page leaves it when its result is stored. doubt: `good` when it failed alone (MAYBE_A_PAGE)
    this.failedPages = new Map();   // page id -> { until, textHash }; kept after `until`, because such a page comes after all others
    /** The queue is read from both ends in turn, so that new bad pages at one cannot keep the other from being scored. Each end has its own
     *  batch size and its `spoilt`: the pages of the smallest batch that failed, one of which is bad. */
    this.lanes = Object.fromEntries(['newest', 'oldest', 'doubted', 'failed'].map(k => [k, { name: k, size: MAX_BATCH_PAGES, spoilt: [], lost: 0 }]));
    this.last = null; this.turned = false; this.turns = 0; this.restUntil = 0; this.picks = 0;
    this.good = 0;                       // batches with a result
    this.written = 0;                    // batches whose results were stored, as far as that went
    this.failingSince = null;            // the first failure after the last batch with a result
    this.answeringSince = Infinity;      // since when batches get a result, or a plain "no head"; Infinity while the lab is away or fails
    this.waiting = () => new Set();
    this.locked = createKeyedLock();   // per page: scan and result are written by replacing the row
    this.batch = null; this.stopped = false; this.retryAt = 0; this.waitMs = 0;
  }

  /** What is known about this page now: { scored: true, flagged, truncated }, or { scored: false, expected } after queueing it.
   *  `expected`: a result can still come, so the page is pending, unless the lab's last answer was that it has no head or another one.
   *  `refused`: the lab will never score this text. */
  look(page, textHash) {
    const known = storedOf(page, textHash, this.config);
    if (known?.error) return { scored: false, expected: false, refused: true };
    if (known) return { scored: true, flagged: known.score >= this.config.steerThreshold, truncated: known.truncated === true };
    const { pageId, text } = page;
    if (this.failedPages.has(pageId) && this.failedPages.get(pageId).textHash !== textHash) this.failedPages.delete(pageId);
    if (!this._failed(pageId)) this._queue(pageId, text);
    return { scored: false, expected: !NO_HEAD.includes(this.state) };
  }
  /** Still queued, or waiting after a failure of its own. */
  isOpen(pageId) { return this.queue.has(pageId) || this._failed(pageId) !== null; }

  _queue(pageId, text) {
    const doubt = this.queue.get(pageId)?.doubt ?? null;
    this.queue.delete(pageId);
    this.queue.set(pageId, { windows: windowsOf(text, this.config.steerModel), doubt });
    if (this.queue.size <= MAX_QUEUE) return;
    this.queue.delete(this.queue.keys().next().value);
    this.stats.dropped++;
  }
  _failed(pageId) {
    const f = this.failedPages.get(pageId);
    return f && this.clock() < f.until ? f : null;
  }
  _fail({ pageId, textHash }, code) {
    this.stats.failed++;
    this.stats.lastFailureCode = code;
    this.queue.delete(pageId);
    this.failedPages.delete(pageId);   // to the end of the map
    if (this.failedPages.size >= MAX_QUEUE) this.failedPages.delete(this.failedPages.keys().next().value);
    this.failedPages.set(pageId, { until: this.clock() + FAILED_FOR_MS, textHash });
  }

  /** Starts a batch when there is one to start. Never throws and waits for nothing; `batch` settles with it. */
  tick() {
    if (this.stopped || this.batch || !this.queue.size || this.clock() < this.retryAt) return;
    this.batch = this._run().finally(() => { this.batch = null; });
  }
  /** Nothing is started or stored from here on; a batch in the lab is not waited for. */
  stop() { this.stopped = true; }

  async _run() {
    let pages = []; const lane = this._lane();
    const failedBefore = this.stats.failed;
    try {
      pages = await this._collect(lane);
      if (!pages.length || this.stopped) return;
      const startedAt = this.clock();
      const results = await this._ask(pages, lane);
      if (this.stopped) return;
      this.state = 'ready'; this.headSeen = true;
      this._answers();
      this.good++; lane.lost = 0; this.failingSince = null; this.waitMs = 0;
      lane.size = Math.min(lane.size * 2, MAX_BATCH_PAGES);
      lane.spoilt = lane.spoilt.filter(id => !pages.some(p => p.pageId === id));
      if (this.stats.failed === failedBefore) this.stats.lastFailureCode = null;
      const at = new Date(this.clock()).toISOString();
      this.stats.lastBatch = { at, pages: pages.length, windows: pages.reduce((n, p) => n + p.windows, 0), ms: this.clock() - startedAt };
      try {
        for (const [i, r] of results.entries()) {
          if (this.stopped) return;
          if (r.code) this._fail(pages[i], r.code);
          if (!r.code || r.code === FINAL) await this._keep(pages[i], r, at);
        }
      } finally { this.written++; }   // also when one could not be stored: the scores before it are there
      this.waitMs = 0;
    } catch (err) {
      const code = safeErrorCode(err);
      this.stats.lastFailureCode = code;
      const pagesDidIt = err.lab && !NOT_THE_PAGES.has(code);
      if (pagesDidIt && lane === this.lanes.failed) this.restUntil = this.clock() + FAILED_REST_MS;
      if (pagesDidIt) this._narrow(lane, pages, code);
      this.waitMs = pagesDidIt && !MAYBE_A_PAGE.has(code) ? 0 : Math.min(this.waitMs ? this.waitMs * 2 : RETRY_MIN_MS, RETRY_MAX_MS);
      this.retryAt = this.clock() + (this.waitMs || RETRY_MIN_MS);
    }
  }
  /** One of these pages may have spoilt the batch: half of them next time; a page that was alone is left alone for a while. */
  _narrow(lane, pages, code) {
    if (code === 'unreachable' && ++lane.lost < 2 && pages.length > 1) return;   // a lab that was just switched off
    lane.size = Math.max(1, Math.floor(pages.length / 2));
    lane.spoilt = pages.length > 1 ? pages.map(p => p.pageId) : [];
    if (pages.length > 1) return;
    const entry = this.queue.get(pages[0].pageId);
    if (!MAYBE_A_PAGE.has(code) || (entry && entry.doubt !== null && entry.doubt < this.good)) this._fail(pages[0], code);
    else if (entry) entry.doubt = this.good;
  }
  _answers() { if (this.answeringSince === Infinity) this.answeringSince = this.clock(); }

  /** Whose turn it is, with the pages it takes from (`ids`). Pages that failed before never share a batch with one that did not: they get
   *  every fourth turn (see FAILED_REST_MS), and all when no other page is left. A page in doubt waits until another one was scored; then it is asked again, every other time at most, so that the others go on. */
  _lane() {
    const { newest, oldest, doubted, failed } = this.lanes;
    const ids = { again: [], untried: [], failed: [], doubted: [] };
    for (const [id, { doubt }] of this.queue) ids[doubt !== null ? (doubt < this.good ? 'again' : 'doubted') : this.failedPages.has(id) ? 'failed' : 'untried'].push(id);
    const take = (lane, from) => Object.assign(lane, { ids: from });
    if (++this.turns % FAILED_EVERY === 0 && ids.failed.length && this.clock() >= this.restUntil) return this.last = take(failed, ids.failed);
    if (ids.again.length && (this.last !== doubted || !ids.untried.length)) return this.last = take(doubted, ids.again);
    if (!ids.untried.length) return this.last = ids.failed.length ? take(failed, ids.failed) : take(doubted, ids.doubted);
    const [lane, other] = this.turned ? [oldest, newest] : [newest, oldest];
    this.turned = !this.turned;
    const theirs = new Set(other.spoilt);
    const mine = ids.untried.filter(id => !theirs.has(id));   // the other end is looking for the bad one among these
    this.last = mine.length ? take(lane, mine) : take(other, ids.untried);
    return this.last;
  }
  /** Those a checkout waits for first, but not all places while there are others. */
  _inOrder(ids) {
    const waiting = this.waiting();
    const first = ids.filter(id => waiting.has(id)); const others = ids.filter(id => !waiting.has(id));
    const out = [];
    let n = this.picks;
    for (let i = 0, k = 0; i < first.length || k < others.length; n++) out.push(i < first.length && (k >= others.length || n % OTHERS_EVERY !== OTHERS_EVERY - 1) ? first[i++] : others[k++]);
    return out;
  }

  /** The next pages of this lane with their text, as many as fit; while it looks for a bad page, half of those it is among. */
  async _collect(lane) {
    const spoilt = lane.spoilt.filter(id => lane.ids.includes(id));
    lane.spoilt = spoilt;
    const most = spoilt.length ? Math.max(1, Math.floor(spoilt.length / 2)) : lane.size;
    const picked = [];
    let planned = 0;
    for (const id of spoilt.length ? spoilt : this._inOrder(lane.name === 'newest' ? [...lane.ids].reverse() : lane.ids)) {
      if (picked.length >= most || planned >= MAX_BATCH_WINDOWS) break;
      const { windows } = this.queue.get(id);
      if (planned + windows > MAX_BATCH_WINDOWS) continue;
      planned += windows;
      picked.push(id);
    }
    this.picks += picked.length;
    const pages = [];
    let used = 0;
    for (const pageId of picked) {
      const { text = null, ...row } = (await this.pages.get(pageId)) ?? {};
      if (typeof text !== 'string') { this.queue.delete(pageId); continue; }   // deleted
      const textHash = textHashOf(text);
      if (storedOf(row, textHash, this.config)) { this.queue.delete(pageId); continue; }
      if (text === '' || charsOf(text) > MAX_PAGE_CHARS) { this._fail({ pageId, textHash }, 'invalid_input'); continue; }
      const windows = windowsOf(text, this.config.steerModel);
      if (used + windows > MAX_BATCH_WINDOWS) { this.queue.set(pageId, { doubt: null, ...this.queue.get(pageId), windows }); continue; }   // its text has grown: a later batch
      used += windows;
      pages.push({ pageId, text, textHash, windows });
    }
    return pages;
  }

  /** Asks the lab. A failure says something about the lab; one of the database (elsewhere) does not. */
  async _ask(pages, lane) {
    try { return this._read(await this.client.pageScore(pages.map(({ pageId, text }) => ({ id: pageId, text }))), pages); } catch (err) {
      const code = safeErrorCode(err);
      this.state = this._stateAfter(code);
      this.failingSince ??= this.clock();
      const gone = GONE.includes(code) && !['doubted', 'failed'].includes(lane.name);   // those may have crashed it, as before
      if (NO_HEAD.includes(this.state)) this._answers(); else if (gone || this.clock() - this.failingSince >= SILENT_MS) this.answeringSince = Infinity;
      throw Object.assign(fault(code), { lab: true });
    }
  }
  _stateAfter(code) {
    if (NO_HEAD.includes(code)) return code;
    if (GONE.includes(code)) return 'unreachable';
    if (code === 'circuit_open') return this.state;   // it was not asked
    if (!NOT_NOW.includes(code)) return 'failing';
    if (this.state === 'model_mismatch') return this.state;   // that it is busy does not say with which head
    return this.headSeen ? 'ready' : 'never_seen';
  }
  /** One { code } or { score, windows, truncated } per page, in their order. An answer that is not whole is refused. */
  _read(answer, pages) {
    const { modelId, headSha256, maxWindows } = this.config.steerModel;
    if (answer?.headSha256 !== headSha256 || answer.modelId !== modelId) throw fault('model_mismatch');
    const { results } = answer;
    const isScore = (r) => r.score >= 0 && r.score <= 1 && Number.isInteger(r.windows) && r.windows >= 1 && r.windows <= maxWindows && typeof r.truncated === 'boolean';
    if (!Array.isArray(results) || results.length !== pages.length || !results.every((r, i) => r?.id === pages[i].pageId && (typeof r.error === 'string' || isScore(r)))) throw fault('invalid_response');
    return results.map(({ error, score, windows, truncated }) => (error === undefined ? { score, windows, truncated } : { code: safeErrorCode({ code: error }) }));
  }

  /** Stores the result, or the final refusal, on the page as it is now. One whose text changed meanwhile stays queued. */
  _keep({ pageId, textHash }, { code, score, windows, truncated }, at) {
    return this.locked(pageId, async () => {
      const page = await this.pages.get(pageId);
      if (this.stopped) return;
      if (typeof page?.text !== 'string' || textHashOf(page.text) !== textHash) return;
      const { version, steerThreshold, steerModel: { modelId, headSha256 } } = this.config;
      const flagged = score >= steerThreshold;
      await this.pages.update({ ...page, steer: { version, modelId, headSha256, textHash, ...(code ? { error: code } : { score, flagged, windows, truncated }), at }, updatedAt: at });
      this.failedPages.delete(pageId);
      if (code) return;
      this.queue.delete(pageId);
      this.stats.scored++;
      if (flagged) this.stats.flagged++;
    });
  }

  status() { return statusOf(this.config, this.state, { ...this.stats, queued: this.queue.size }); }
}
