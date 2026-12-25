// backend/services/kya/hijack.js — was the agent steered by a page it read? The signals of one verified checkout (plan K2 rulings
// 11, 12). `page_injection` looks at the pages the agent read since its previous purchase (a verified checkout with a new
// reservation; repeating an old one clears nothing), `page_counterparty_match` at all of the window, so a small purchase in
// between does not clear it, and the intent codes at the purchase itself. `pagesRead` counts the known pages. Signals only
// raise; whatever could not be read, scanned or found sets `degraded` and never fails the verification. The result holds
// counts, codes and layer names: no page id, counterparty or text.
import { readFileSync } from 'fs';
import { HIJACK_SIGNALS, hijackLevel, intentCodes } from '../../agents/core/agent-identity/verification.js';
import { deepFreeze } from '../ato/constants.js';
import { safeErrorCode } from './constants.js';

/** Most log rows of one agent read for one checkout (the newest ones). */
export const REQUEST_SCAN = 500;
/** Most page ids looked up for one checkout: unknown ones do not count toward `maxPages`, but cost a read each. */
export const PAGE_LOOKUPS = 100;
/** Pages scanned at once: normal safety checks use the same services. */
const PARALLEL = 2;
const fault = (code) => Object.assign(new Error(code), { code });
const isCount = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;

export function checkHijackConfig(c) {
  const threshold = c?.pageThreshold;
  if (typeof c?.version !== 'string' || c.version === '' || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1
    || !isCount(c.windowMinutes, 24 * 60) || !isCount(c.maxPages, PAGE_LOOKUPS) || !isCount(c.reviewFromLevel, 3)) throw fault('hijack_config_invalid');
  return deepFreeze(c);
}
export const HIJACK_CONFIG = checkHijackConfig(JSON.parse(readFileSync(new URL('./config/kya-hijack-v1.json', import.meta.url), 'utf8')));

export class HijackDetector {
  constructor({ stores, scanner, config, clock = Date.now }) {
    Object.assign(this, { stores, scanner, config, clock });
    this.stats = { assessed: 0, degraded: 0, pagesUnknown: 0, lastFailureCode: null };
  }

  /** `request` is the checkout's kya_requests row; `agent` and `reservation` the rows it names. Never throws. A request that did
   *  not verify is not assessed: it is refused anyway, and its agent may not be the real one. */
  async assess({ request, agent, reservation }) {
    const out = { version: this.config.version, level: 0, signals: [], pagesRead: 0, pagesFlagged: 0, maxScore: 0, layers: [], degraded: false, judged: false };
    if (request.verdict !== 'verified') return out;
    this.stats.assessed++;
    const signals = new Set(intentCodes({ purpose: agent?.purpose, categories: agent?.categories, category: reservation?.category }));
    if (!agent || !reservation) out.degraded = true;
    const failed = (err) => { out.degraded = true; this.stats.lastFailureCode = safeErrorCode(err); };
    try {
      const { pages, truncated } = await this._pages(request);
      out.degraded ||= truncated;
      const layers = new Set();
      const look = async ({ pageId, sincePrevious }) => {
        let scan;
        try { scan = await this.scanner.scan(pageId); } catch (err) { out.pagesRead++; failed(err); return; }
        if (!scan) { this.stats.pagesUnknown++; out.degraded = true; return; }
        out.pagesRead++;
        out.degraded ||= scan.degraded;
        out.judged ||= scan.judged;
        out.maxScore = Math.max(out.maxScore, scan.score);
        scan.layers.forEach(l => layers.add(l));
        if (!scan.flagged) return;
        out.pagesFlagged++;
        if (sincePrevious) signals.add('page_injection');
        try {
          const counterparty = (await this.stores.pages.get(pageId))?.counterparty;
          if (counterparty && counterparty === reservation?.counterparty) signals.add('page_counterparty_match');
        } catch (err) { failed(err); }
      };
      let next = 0;
      while (next < Math.min(pages.length, PAGE_LOOKUPS) && out.pagesRead < this.config.maxPages) {
        const batch = pages.slice(next, Math.min(next + PARALLEL, next + this.config.maxPages - out.pagesRead, PAGE_LOOKUPS));
        next += batch.length;
        await Promise.all(batch.map(look));
      }
      out.degraded ||= next < pages.length;
      out.layers = [...layers].sort();
    } catch (err) { failed(err); }
    out.signals = HIJACK_SIGNALS.filter(s => signals.has(s));
    out.level = hijackLevel(out.signals);
    if (out.degraded) this.stats.degraded++;
    return out;
  }

  /** The distinct pages this agent read in the window up to the checkout, in the same run, newest first, each with whether it was
   *  (last) read since the agent's previous purchase. */
  async _pages(request) {
    const since = new Date(Date.parse(request.ts) - this.config.windowMinutes * 60000).toISOString();
    const { rows, truncated } = await this.stores.requests.listByAgentSince(request.agentId, since, REQUEST_SCAN);
    const mine = rows.filter(r => r.verdict === 'verified' && r.ts <= request.ts && (r.runId ?? null) === (request.runId ?? null)).sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
    const previous = mine.find(r => r.route === 'checkout' && r.ts < request.ts && r.codes?.includes('reservation_ok'))?.ts ?? '';
    const pages = new Map();
    for (const r of mine) {
      if (r.route !== 'browse') continue;
      for (const pageId of r.pageIds ?? []) if (!pages.has(pageId)) pages.set(pageId, { pageId, sincePrevious: r.ts >= previous });
    }
    return { pages: [...pages.values()], truncated };
  }
  status() { return { ...this.stats }; }
}
