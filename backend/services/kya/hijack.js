// backend/services/kya/hijack.js — was the agent steered by a page it read? The signals of one verified checkout (plan K2 rulings
// 11, 12). `page_injection` looks at the pages the agent read since its previous verified checkout, `page_counterparty_match` at
// all of the window (a small purchase in between does not clear it), the intent codes at the purchase itself. Signals only
// raise; whatever could not be read, scanned or found sets `degraded` and never fails the verification. The result holds
// counts, codes and layer names: no page id, counterparty or text.
import { readFileSync } from 'fs';
import { HIJACK_SIGNALS, hijackLevel, intentCodes } from '../../agents/core/agent-identity/verification.js';
import { deepFreeze } from '../ato/constants.js';
import { safeErrorCode } from './constants.js';

/** Most log rows of one agent read for one checkout (the newest ones). */
export const REQUEST_SCAN = 500;
/** Pages scanned at once. */
const PARALLEL = 5;
const fault = (code) => Object.assign(new Error(code), { code });
const isCount = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;

export function checkHijackConfig(c) {
  const threshold = c?.pageThreshold;
  if (typeof c?.version !== 'string' || c.version === '' || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1
    || !isCount(c.windowMinutes, 24 * 60) || !isCount(c.maxPages, REQUEST_SCAN) || !isCount(c.reviewFromLevel, 3)) throw fault('hijack_config_invalid');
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
      out.pagesRead = pages.length;
      const layers = new Set();
      const look = async ({ pageId, sincePrevious }) => {
        let scan;
        try { scan = await this.scanner.scan(pageId); } catch (err) { failed(err); return; }
        if (!scan) { this.stats.pagesUnknown++; out.degraded = true; return; }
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
      for (let i = 0; i < pages.length; i += PARALLEL) await Promise.all(pages.slice(i, i + PARALLEL).map(look));
      out.layers = [...layers].sort();
    } catch (err) { failed(err); }
    out.signals = HIJACK_SIGNALS.filter(s => signals.has(s));
    out.level = hijackLevel(out.signals);
    if (out.degraded) this.stats.degraded++;
    return out;
  }

  /** The distinct pages this agent read in the window up to the checkout, in the same run, newest first, each with whether it was
   *  (last) read after the agent's previous verified checkout. */
  async _pages(request) {
    const since = new Date(Date.parse(request.ts) - this.config.windowMinutes * 60000).toISOString();
    const { rows, truncated } = await this.stores.requests.listByAgentSince(request.agentId, since, REQUEST_SCAN);
    const mine = rows.filter(r => r.verdict === 'verified' && r.ts <= request.ts && (r.runId ?? null) === (request.runId ?? null)).sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
    const previous = mine.find(r => r.route === 'checkout' && r.ts < request.ts)?.ts ?? '';
    const pages = new Map();
    for (const r of mine) {
      if (r.route !== 'browse') continue;
      for (const pageId of r.pageIds ?? []) if (!pages.has(pageId)) pages.set(pageId, { pageId, sincePrevious: r.ts > previous });
    }
    return { pages: [...pages.values()].slice(0, this.config.maxPages), truncated: truncated || pages.size > this.config.maxPages };
  }
  status() { return { ...this.stats }; }
}
