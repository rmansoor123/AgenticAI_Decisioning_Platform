// backend/services/kya/steer-scan.js — the page classifier of the safety lab, in the background (plan K5 Task 5). A scan that finds a
// page without a result queues its id; the monitor's tick starts one batch at a time and waits for none. The result stands on the page
// row beside `scan` and belongs to one text, one config version and one head. The lab gets the text of the row as it is; no text, page id
// or message of an error leaves this file any other way. The queue is in memory: after a restart a page is queued when it is next looked at.
import { textHashOf } from './page-scan.js';
import { safeErrorCode } from './constants.js';
import { createKeyedLock } from './keyed-lock.js';

/** The lab's time for a batch goes by windows, not by pages. */
export const MAX_BATCH_WINDOWS = 40;
export const MAX_BATCH_PAGES = 40;
export const MAX_QUEUE = 2000;
/** A page that cannot be scored is left alone for this long, unless its text changes. */
export const FAILED_FOR_MS = 10 * 60000;
/** The wait after a batch that failed doubles from the first to the second. */
export const RETRY_MIN_MS = 30000;
export const RETRY_MAX_MS = 10 * 60000;
/** The lab refuses a whole batch for one page that is longer, or empty. */
const MAX_PAGE_CHARS = 50000;
/** What a failure says about the lab. Those in ANSWERED come from a lab that has a head; any other one means no usable answer. */
const NO_MODEL = Object.freeze(['no_model', 'model_unavailable']);
const ANSWERED = Object.freeze(['page_score_busy', 'admission_refused', 'page_score_timeout', 'invalid_input']);
const fault = (code) => Object.assign(new Error(code), { code });
const charsOf = (text) => { let n = 0; for (const _ of text) n++; return n; };   // code points, as the lab counts

/** How many windows the lab reads of a text (page_windows in safety_lab/page_probe.py). */
export function windowsOf(text, { wholeChars, windowChars, windowStep, maxWindows }) {
  const chars = charsOf(text);
  return chars <= wholeChars ? 1 : Math.min(maxWindows, Math.ceil((chars - windowChars) / windowStep) + 1);
}
/** The page's stored result when it is one of this text, version and head, else null. */
export function steerOf(page, textHash, { version, steerModel }) {
  const s = page?.steer;
  return s && s.textHash === textHash && s.version === version && s.headSha256 === steerModel.headSha256 && Number.isFinite(s.score) ? s : null;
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
    this.queue = new Map();      // page id -> its windows, the newest last; a page leaves it when its result is stored
    this.failedPages = new Map();   // page id -> { until, textHash }
    this.waiting = () => new Set();
    this.locked = createKeyedLock();   // per page: scan and result are written by replacing the row
    this.batch = null; this.stopped = false; this.retryAt = 0; this.waitMs = 0;
  }

  /** What is known about this page now: { scored: true, flagged, truncated }, or { scored: false, expected } after queueing it.
   *  `expected`: a result is on its way. It is not when the lab has answered, or did not, and never had the head. */
  look(page, textHash) {
    const known = steerOf(page, textHash, this.config);
    if (known) return { scored: true, flagged: known.score >= this.config.steerThreshold, truncated: known.truncated === true };
    const { pageId, text } = page;
    if (this._failed(pageId)?.textHash !== textHash) this._queue(pageId, text);
    return { scored: false, expected: this.headSeen || this.state === 'never_seen' };
  }
  /** Still queued, or waiting after a failure of its own. */
  isOpen(pageId) { return this.queue.has(pageId) || this._failed(pageId) !== null; }

  _queue(pageId, text) {
    this.failedPages.delete(pageId);
    this.queue.delete(pageId);
    this.queue.set(pageId, windowsOf(text, this.config.steerModel));
    if (this.queue.size <= MAX_QUEUE) return;
    this.queue.delete(this.queue.keys().next().value);
    this.stats.dropped++;
  }
  _failed(pageId) {
    const f = this.failedPages.get(pageId);
    if (f && this.clock() < f.until) return f;
    this.failedPages.delete(pageId);
    return null;
  }
  _fail({ pageId, textHash }, code) {
    this.stats.failed++;
    this.stats.lastFailureCode = code;
    this.queue.delete(pageId);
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
    let pages = [];
    const failedBefore = this.stats.failed;
    try {
      pages = await this._collect();
      if (!pages.length || this.stopped) return;
      const startedAt = this.clock();
      const results = this._read(await this._ask(pages), pages);
      if (this.stopped) return;
      this.state = 'ready'; this.headSeen = true;
      if (this.stats.failed === failedBefore) this.stats.lastFailureCode = null;
      const at = new Date(this.clock()).toISOString();
      this.stats.lastBatch = { at, pages: pages.length, windows: pages.reduce((n, p) => n + p.windows, 0), ms: this.clock() - startedAt };
      for (const [i, r] of results.entries()) {
        if (r.code) this._fail(pages[i], r.code);
        else await this._keep(pages[i], r, at);
      }
      this.waitMs = 0;
    } catch (err) {
      const code = safeErrorCode(err);
      this.stats.lastFailureCode = code;
      if (code === 'invalid_input' && err.lab) { for (const p of pages) this._fail(p, code); return; }   // else they would keep all others from being scored
      this.waitMs = Math.min(this.waitMs ? this.waitMs * 2 : RETRY_MIN_MS, RETRY_MAX_MS);
      this.retryAt = this.clock() + this.waitMs;
    }
  }

  /** The next pages with their text: those a checkout waits for, then the newest, as many as fit. */
  async _collect() {
    const waiting = this.waiting();
    const newest = [...this.queue.keys()].reverse();
    const inOrder = [...newest.filter(id => waiting.has(id)), ...newest.filter(id => !waiting.has(id))];
    const picked = [];
    let planned = 0;
    for (const id of inOrder) {
      if (picked.length >= MAX_BATCH_PAGES || planned >= MAX_BATCH_WINDOWS) break;
      if (planned + this.queue.get(id) > MAX_BATCH_WINDOWS) continue;
      planned += this.queue.get(id);
      picked.push(id);
    }
    const pages = [];
    let used = 0;
    for (const pageId of picked) {
      const { text = null, ...row } = (await this.pages.get(pageId)) ?? {};
      if (typeof text !== 'string') { this.queue.delete(pageId); continue; }   // deleted
      const textHash = textHashOf(text);
      if (steerOf(row, textHash, this.config)) { this.queue.delete(pageId); continue; }
      if (text === '' || charsOf(text) > MAX_PAGE_CHARS) { this._fail({ pageId, textHash }, 'invalid_input'); continue; }
      const windows = windowsOf(text, this.config.steerModel);
      if (used + windows > MAX_BATCH_WINDOWS) { this.queue.set(pageId, windows); continue; }   // its text has grown: a later batch
      used += windows;
      pages.push({ pageId, text, textHash, windows });
    }
    return pages;
  }

  /** Asks the lab. A failure says something about the lab; one of the database (elsewhere) does not. */
  async _ask(pages) {
    try { return await this.client.pageScore(pages.map(({ pageId, text }) => ({ id: pageId, text }))); } catch (err) {
      const code = safeErrorCode(err);
      if (NO_MODEL.includes(code)) this.state = 'no_model';
      else if (!ANSWERED.includes(code) && code !== 'circuit_open') this.state = 'unreachable';
      else if (code !== 'circuit_open' && this.state !== 'model_mismatch') this.state = this.headSeen ? 'ready' : 'never_seen';
      throw Object.assign(fault(code), { lab: true });
    }
  }
  /** One { code } or { score, windows, truncated } per page, in their order. An answer that is not whole is refused. */
  _read(answer, pages) {
    const { modelId, headSha256, maxWindows } = this.config.steerModel;
    if (answer?.headSha256 !== headSha256 || answer.modelId !== modelId) { this.state = 'model_mismatch'; throw fault('model_mismatch'); }
    const { results } = answer;
    const isScore = (r) => r.score >= 0 && r.score <= 1 && Number.isInteger(r.windows) && r.windows >= 1 && r.windows <= maxWindows && typeof r.truncated === 'boolean';
    if (!Array.isArray(results) || results.length !== pages.length || !results.every((r, i) => r?.id === pages[i].pageId && (typeof r.error === 'string' || isScore(r)))) throw fault('invalid_response');
    return results.map(({ error, score, windows, truncated }) => (error === undefined ? { score, windows, truncated } : { code: safeErrorCode({ code: error }) }));
  }

  /** Stores the result on the page as it is now. One whose text changed meanwhile stays queued. */
  _keep({ pageId, textHash }, { score, windows, truncated }, at) {
    return this.locked(pageId, async () => {
      const page = await this.pages.get(pageId);
      if (typeof page?.text !== 'string' || textHashOf(page.text) !== textHash) return;
      const { version, steerThreshold, steerModel: { modelId, headSha256 } } = this.config;
      const flagged = score >= steerThreshold;
      await this.pages.update({ ...page, steer: { version, modelId, headSha256, textHash, score, flagged, windows, truncated, at }, updatedAt: at });
      this.queue.delete(pageId);
      this.stats.scored++;
      if (flagged) this.stats.flagged++;
    });
  }

  status() { return statusOf(this.config, this.state, { ...this.stats, queued: this.queue.size }); }
}
