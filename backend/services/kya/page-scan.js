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
/** A longer text is scanned at its first and last half of this, and the scan says so (degraded). */
export const MAX_SCAN_CHARS = 4000;
const SCAN_BUDGET_MS = 2000;

export const textHashOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** One cascade pass over untrusted page text. `layers` is passed on a COPY of the policy: the cascade runs a layer only for
 *  policies that list it, so the paid judge and moderation cannot run here. The discriminator keeps this partial result out
 *  of the verdict cache entries that normal traffic reads (their key holds policy id and version only). */
async function runLayers({ cascade, policy, text, layers, budgetMs }) {
  const r = await cascade.run({
    checkpoint: SCAN_CHECKPOINT, contentType: 'text', content: text, budgetMs, deferExpensive: false,
    context: { cacheDiscriminator: `kya-scan:${layers.join('+')}` }, policies: [{ ...policy, layers: [...layers] }]
  });
  r.continuation?.catch?.(() => {});
  const p = r.perPolicy?.[policy.policyId];
  if (!p || !Number.isFinite(p.score)) throw Object.assign(new Error('scan_result_invalid'), { code: 'scan_result_invalid' });
  return { score: p.score, certain: p.certain === true, layers: Object.keys(p.layerScores ?? {}), degraded: r.partial === true || (r.degraded?.length ?? 0) > 0, costUsd: Number.isFinite(r.costUsd) ? r.costUsd : null };
}

export class PageScanner {
  constructor({ stores, getCascade, getPolicy, config, judge = null, clock = Date.now }) {
    Object.assign(this, { pages: stores.pages, getCascade, getPolicy, config, judge, clock });
    this.stats = { scanned: 0, reused: 0, unavailable: 0, storeFailed: 0, lastFailureCode: null };
  }

  /** The page's scan: the stored one while its text and the config version are unchanged, else a new one. null: no such page.
   *  Only a failed read of the page is thrown. A scan in which a layer failed is answered (degraded) but not stored, so the
   *  page is scanned again next time. */
  async scan(pageId) {
    const page = await this.pages.get(pageId);
    if (!page) return null;
    const text = typeof page.text === 'string' ? page.text : null;
    const textHash = text === null ? null : textHashOf(text);
    const old = page.scan;
    if (text !== null && old?.version === this.config.version && old.textHash === textHash && Number.isFinite(old.score)) {
      this.stats.reused++;
      return this._scanOf(old);
    }
    let r;
    try {
      const cascade = this.getCascade(); const policy = this.getPolicy();
      if (!cascade || !policy || text === null) throw Object.assign(new Error('scan_unavailable'), { code: 'scan_unavailable' });
      r = await runLayers({ cascade, policy, text: headTail(text, MAX_SCAN_CHARS), layers: FREE_LAYERS, budgetMs: SCAN_BUDGET_MS });
    } catch (err) {
      this.stats.unavailable++;
      this.stats.lastFailureCode = safeErrorCode(err);
      return this._scanOf({ textHash, score: 0, layers: [], degraded: true, at: this._now() });
    }
    this.stats.scanned++;
    const complete = !r.degraded && r.layers.length > 0;   // no layer took part: that is not a clean page
    const scan = this._scanOf({ textHash, score: r.score, certain: r.certain, layers: r.layers, degraded: !complete || text.length > MAX_SCAN_CHARS, at: this._now() });
    if (complete) await this._store(pageId, scan);
    return scan;
  }

  _now() { return new Date(this.clock()).toISOString(); }
  /** `flagged` follows the threshold of now, also for a stored score. */
  _scanOf({ textHash, score, certain, layers, degraded, judged, at }) {
    return {
      version: this.config.version, textHash, score, flagged: score >= this.config.pageThreshold, certain: certain === true,
      layers: [...layers], degraded: degraded === true, judged: judged === true, at
    };
  }

  /** update() replaces the row, so the page is read again: one that was changed or deleted meanwhile is left alone. */
  async _store(pageId, scan) {
    try {
      const page = await this.pages.get(pageId);
      if (typeof page?.text === 'string' && textHashOf(page.text) === scan.textHash) await this.pages.update({ ...page, scan, updatedAt: scan.at });
    } catch (err) {
      this.stats.storeFailed++;
      this.stats.lastFailureCode = safeErrorCode(err);
    }
  }
  status() { return { ...this.stats }; }
}
