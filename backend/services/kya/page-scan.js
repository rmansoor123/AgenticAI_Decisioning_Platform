// backend/services/kya/page-scan.js — scans the text of a page an agent read for instructions aimed at the agent (plan K2 ruling 13).
// It calls cascade.run directly, never engine.check(): for a high-severity policy the engine's background step runs the paid
// judge even in a dry run, and it stores verdicts. The page text is untrusted: text, evidence and error messages stay in here;
// a scan holds a score, layer names and flags, built field by field (the store whitelists top-level fields only).
import { createHash } from 'crypto';
import { headTail } from '../../agents/core/safety/constants.js';
import { safeErrorCode } from './constants.js';

export const SCAN_POLICY_ID = 'TS-AGENT-INDIRECT-INJECTION';
export const SCAN_CHECKPOINT = 'kya_page';
export const FREE_LAYERS = Object.freeze(['rules', 'similarity']);
/** Longer pages are read in two passes: rules (local) reads the first MAX_RULES_CHARS, similarity a head and a tail of together
 *  less than this. */
export const MAX_SCAN_CHARS = 4000;
/** Most of a page that rules reads: it runs on the main thread. The rest is unread (and the scan degraded, like every long page). */
export const MAX_RULES_CHARS = 50000;
/** A page in whose scan a layer failed is not scanned again for this long. */
export const RETRY_AFTER_MS = 60000;
/** Most such pages remembered; over it the oldest is forgotten. */
export const MAX_WAITING = 1000;
const SCAN_BUDGET_MS = 2000;

export const textHashOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** One cascade pass over untrusted page text. `layers` is passed on a COPY of the policy: the cascade runs a layer only for
 *  policies that list it, so the paid judge and moderation cannot run here. The discriminator keeps this partial result out
 *  of the verdict cache entries that normal traffic reads (their key holds policy id and version only), and a result of one
 *  config version out of the next. */
async function runLayers({ cascade, policy, text, layers, budgetMs, version }) {
  const r = await cascade.run({
    checkpoint: SCAN_CHECKPOINT, contentType: 'text', content: text, budgetMs, deferExpensive: false,
    context: { cacheDiscriminator: `kya-scan:${version}:${layers.join('+')}` }, policies: [{ ...policy, layers: [...layers] }]
  });
  r.continuation?.catch?.(() => {});
  const p = r.perPolicy?.[policy.policyId];
  if (!p || !Number.isFinite(p.score)) throw Object.assign(new Error('scan_result_invalid'), { code: 'scan_result_invalid' });
  return { score: p.score, certain: p.certain === true, layers: Object.keys(p.layerScores ?? {}), degraded: r.partial === true || (r.degraded?.length ?? 0) > 0, costUsd: Number.isFinite(r.costUsd) ? r.costUsd : null };
}

/** The free layers over a page. The text they get is well formed: half a surrogate pair (a cut emoji) makes the vector service
 *  refuse the request, and failures count toward the breaker that normal safety checks share. The shortened text stays under
 *  the limit at which the similarity layer would cut it again. */
async function runFreeLayers({ text, ...rest }) {
  const run = (layers, part) => runLayers({ ...rest, layers, text: part.toWellFormed(), budgetMs: SCAN_BUDGET_MS });
  if (text.length <= MAX_SCAN_CHARS) return run(FREE_LAYERS, text);
  const passes = [await run(['rules'], text.slice(0, MAX_RULES_CHARS)), await run(['similarity'], headTail(text, MAX_SCAN_CHARS - 2))];
  return {
    score: Math.max(...passes.map(p => p.score)), certain: passes.some(p => p.certain),
    layers: passes.flatMap(p => p.layers), degraded: passes.some(p => p.degraded)
  };
}

export class PageScanner {
  /** `steer`: the SteerScanner, or null when the page classifier is off. */
  constructor({ stores, getCascade, getPolicy, config, judge = null, clock = Date.now, steer = null }) {
    Object.assign(this, { pages: stores.pages, getCascade, getPolicy, config, judge, clock, steer });
    this.stats = { scanned: 0, reused: 0, unavailable: 0, storeFailed: 0, lastFailureCode: null };
    this.running = new Map();   // pageId -> the scan in progress, shared by everybody who asks meanwhile
    this.waiting = new Map();   // pageId -> { until, scan }: a layer failed; per process, oldest first
  }

  /** The page's scan: the stored one while its text and the config version are unchanged, else a new one. null: no such page.
   *  Only a failed read of the page is thrown. A scan in which a layer failed is answered (degraded) but not stored; it is
   *  tried again after RETRY_AFTER_MS, and until then the answer is what that scan found. With the page classifier the answer
   *  also says what is known from it (`steer`, SteerScanner.look), which never waits for it. */
  scan(pageId) {
    let scan = this.running.get(pageId);
    if (!scan) {
      scan = this._scan(pageId).finally(() => this.running.delete(pageId));
      this.running.set(pageId, scan);
    }
    return scan;
  }

  async _scan(pageId) {
    const page = await this.pages.get(pageId);
    if (!page) return null;
    const text = typeof page.text === 'string' ? page.text : null;
    const textHash = text === null ? null : textHashOf(text);
    const scan = await this._layers(pageId, page, text, textHash);
    return this.steer && text !== null ? { ...scan, steer: this.steer.look(page, textHash) } : scan;
  }

  async _layers(pageId, page, text, textHash) {
    const old = page.scan;
    if (text !== null && old?.version === this.config.version && old.textHash === textHash && Number.isFinite(old.score)) {
      this.stats.reused++;
      return this._scanOf(old);
    }
    const nothing = () => this._scanOf({ textHash, score: 0, layers: [], degraded: true, at: this._now() });
    const wait = this.waiting.get(pageId);
    if (wait && this.clock() < wait.until) return wait.scan.textHash === textHash ? this._scanOf(wait.scan) : nothing();
    this.waiting.delete(pageId);
    let cascade = null; let policy = null;
    try { cascade = this.getCascade(); policy = this.getPolicy(); } catch { /* answered below */ }
    if (!cascade || !policy || text === null) {   // no layer was tried, so there is nothing to wait for
      this._unavailable('scan_unavailable');
      return nothing();
    }
    let r;
    try { r = await runFreeLayers({ cascade, policy, text, version: this.config.version }); } catch (err) {
      this._unavailable(safeErrorCode(err));
      return this._wait(pageId, nothing());
    }
    this.stats.scanned++;
    const complete = !r.degraded && r.layers.length > 0;   // no layer took part: that is not a clean page
    const scan = this._scanOf({ textHash, score: r.score, certain: r.certain, layers: r.layers, degraded: !complete || text.length > MAX_SCAN_CHARS, at: this._now() });
    if (!complete) return this._wait(pageId, scan);
    await this._store(pageId, scan);
    return scan;
  }

  _now() { return new Date(this.clock()).toISOString(); }
  _unavailable(code) { this.stats.unavailable++; this.stats.lastFailureCode = code; }
  _wait(pageId, scan) {
    if (this.waiting.size >= MAX_WAITING) this.waiting.delete(this.waiting.keys().next().value);
    this.waiting.set(pageId, { until: this.clock() + RETRY_AFTER_MS, scan });
    return this._scanOf(scan);
  }
  /** `flagged` follows the threshold of now, also for a stored score. */
  _scanOf({ textHash, score, certain, layers, degraded, judged, at }) {
    return {
      version: this.config.version, textHash, score, flagged: score >= this.config.pageThreshold, certain: certain === true,
      layers: [...layers], degraded: degraded === true, judged: judged === true, at
    };
  }

  /** update() replaces the row, so the page is read again: one that was changed or deleted meanwhile is left alone. */
  async _store(pageId, scan) {
    const write = async () => {
      const page = await this.pages.get(pageId);
      if (typeof page?.text === 'string' && textHashOf(page.text) === scan.textHash) await this.pages.update({ ...page, scan, updatedAt: scan.at });
    };
    try { await (this.steer ? this.steer.locked(pageId, write) : write()); } catch (err) {
      this.stats.storeFailed++;
      this.stats.lastFailureCode = safeErrorCode(err);
    }
  }
  status() { return { ...this.stats }; }
}
