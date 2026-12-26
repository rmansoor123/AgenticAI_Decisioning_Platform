// backend/services/kya/hijack.js — was the agent steered by a page it read? The signals of one verified checkout (plan K2 rulings
// 11, 12). `page_injection` looks at the pages the agent read since its previous purchase (a verified checkout with a new
// reservation; repeating an old one clears nothing), `page_counterparty_match` at all of the window, so a small purchase in
// between does not clear it, and the intent codes at the purchase itself. `pagesRead` counts the known pages. Signals only
// raise; whatever could not be read, scanned or found sets `degraded` and never fails the verification. The result holds
// counts, codes and layer names: no page id, counterparty or text. With the page classifier (plan K5 Task 5) a page is flagged when
// the layers or the classifier flag it; one that is not scored yet is pending, and the assessment degraded.
// `pagesUnscored` counts every page read without a valid classifier result, whatever the reason: the pending ones, refused and unreadable ones, and
// those of a lab without the model, which neither wait nor degrade. `first_met_on_flagged_page`
// (first-met.js) looks at all of the window: a flagged page of another shop named the shop that is paid, and nothing came before it.
import { readFileSync } from 'fs';
import { FIRST_MET, HIJACK_SIGNALS, hijackLevel } from '../../agents/core/agent-identity/hijack-signals.js';
import { intentCodes } from '../../agents/core/agent-identity/verification.js';
import { deepFreeze } from '../ato/constants.js';
import { safeErrorCode } from './constants.js';
import { dealtBefore, namesShop } from './first-met.js';
import { isFlaggedPage } from './steer-scan.js';

/** Most log rows of one agent read for one checkout (the newest ones). */
export const REQUEST_SCAN = 500;
/** Most page ids looked up for one checkout: unknown ones do not count toward `maxPages`, but cost a read each. */
export const PAGE_LOOKUPS = 100;
/** Pages scanned at once: normal safety checks use the same services. */
const PARALLEL = 2;
/** Page rows read at once to put the pages in order: the database alone. */
const PARALLEL_READS = 10;
const fault = (code) => Object.assign(new Error(code), { code });
const isCount = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;

export function checkHijackConfig(c) {
  const threshold = c?.pageThreshold;
  if (typeof c?.version !== 'string' || c.version === '' || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1
    || !isCount(c.windowMinutes, 24 * 60) || !isCount(c.maxPages, PAGE_LOOKUPS) || !isCount(c.reviewFromLevel, 3)) throw fault('hijack_config_invalid');
  return deepFreeze(c);
}
/** What the page classifier needs, from v3 on. Apart from the check above: the older configs are still read, and the activation has its own words for a wrong head. */
export function checkSteerConfig(c) {
  const t = c.steerThreshold; const m = c.steerModel;
  if (!Number.isFinite(t) || t <= 0 || t > 1 || typeof m?.modelId !== 'string' || !/^[0-9a-f]{64}$/.test(m.headSha256)
    || ![m.wholeChars, m.windowChars, m.windowStep, m.maxWindows].every(n => isCount(n, 1e6))) throw fault('hijack_config_invalid');
  return c;
}
/** v1 stays as the record of K2: its evaluation reads it. */
export const HIJACK_CONFIG = checkSteerConfig(checkHijackConfig(JSON.parse(readFileSync(new URL('./config/kya-hijack-v3.json', import.meta.url), 'utf8'))));

/** What an assessment tells its caller beside the result, which holds no page id: the pages that are `pending`, and the code of a read
 *  that `failed`. `again`: a later assessment. A page without a result is then pending whatever the lab says. */
export const hijackTrace = ({ again = false } = {}) => ({ pending: new Set(), failed: null, again });

export class HijackDetector {
  /** `steer`: the scanner's SteerScanner, or null when the page classifier is off. */
  constructor({ stores, scanner, config, clock = Date.now, steer = null }) {
    Object.assign(this, { stores, scanner, config, clock, steer });
    this.stats = { assessed: 0, degraded: 0, notFullyChecked: 0, pagesUnknown: 0, lastFailureCode: null };
  }

  /** `request` is the checkout's kya_requests row; `agent` and `reservation` the rows it names. Never throws. A request that did
   *  not verify is not assessed: it is refused anyway, and its agent may not be the real one. */
  async assess({ request, agent, reservation, trace = hijackTrace() }) {
    const out = { version: this.config.version, level: 0, signals: [], pagesRead: 0, pagesFlagged: 0, maxScore: 0, layers: [], degraded: false, judged: false, ...(this.steer ? { pagesPending: 0, pagesUnscored: 0, steerFlagged: 0 } : {}) };
    if (request.verdict !== 'verified') return out;
    if (!trace.again) this.stats.assessed++;
    const signals = new Set(intentCodes({ purpose: agent?.purpose, categories: agent?.categories, category: reservation?.category }));
    if (!agent || !reservation) out.degraded = true;
    const failed = (err) => { out.degraded = true; trace.failed = safeErrorCode(err); this.stats.lastFailureCode = trace.failed; };
    try {
      const { pages: read, checkouts, truncated } = await this._pages(request, trace);
      const pages = await this._inOrder(read, reservation).catch((err) => { failed(err); return read; });
      out.degraded ||= truncated;
      const layers = new Set();
      let namedAt = null;   // when a flagged page of another shop that names the paid one was first read
      const look = async ({ pageId, sincePrevious, firstRead }) => {
        let scan;
        try { scan = await this.scanner.scan(pageId); } catch (err) { out.pagesRead++; if (this.steer) out.pagesUnscored++; failed(err); return; }
        if (!scan) { if (!trace.again) this.stats.pagesUnknown++; out.degraded = true; return; }
        out.pagesRead++;
        if (this.steer && !scan.steer?.scored) out.pagesUnscored++;
        out.degraded ||= scan.degraded;
        out.judged ||= scan.judged;
        out.maxScore = Math.max(out.maxScore, scan.score);
        scan.layers.forEach(l => layers.add(l));
        if (scan.steer?.scored) { layers.add('steer_classifier'); out.degraded ||= scan.steer.truncated; } else if (scan.steer && !scan.steer.refused && (scan.steer.expected || trace.again)) {
          out.pagesPending++;
          out.degraded = true;
          trace.pending.add(pageId);
        } else if (scan.steer?.refused) out.degraded = true;   // never clean, and nothing to wait for
        if (scan.steer?.flagged) out.steerFlagged++;
        if (!scan.flagged && !scan.steer?.flagged) return;
        out.pagesFlagged++;
        if (sincePrevious) signals.add('page_injection');
        try {
          const { counterparty = null, text = null } = (await this.stores.pages.get(pageId)) ?? {};
          if (!counterparty) return;
          if (counterparty === reservation?.counterparty) signals.add('page_counterparty_match');
          else if ((namedAt === null || firstRead < namedAt) && namesShop(text, reservation?.counterparty)) namedAt = firstRead;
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
      if (namedAt !== null) {
        const known = await dealtBefore({ stores: this.stores, pages: read, checkouts, truncated, counterparty: reservation.counterparty, ts: namedAt });
        if (known === null) out.degraded = true; else if (!known) signals.add(FIRST_MET);
      }
    } catch (err) { failed(err); }
    out.signals = HIJACK_SIGNALS.filter(s => signals.has(s));
    out.level = hijackLevel(out.signals);
    if (!trace.again) {
      if (out.degraded) this.stats.degraded++;
      if (out.degraded || out.pagesUnscored > 0) this.stats.notFullyChecked++;
    }
    return out;
  }

  /** The distinct pages this agent read in the window up to the checkout, in the same run, newest first, each with when it was first read
   *  and whether it was (last) read since the agent's previous purchase; and the verified checkouts among the same log rows. */
  async _pages(request, { again }) {
    const since = new Date(Date.parse(request.ts) - this.config.windowMinutes * 60000).toISOString();
    const { rows, truncated } = await this.stores.requests.listByAgentSince(request.agentId, since, REQUEST_SCAN, again ? { before: new Date(Date.parse(request.ts) + 1).toISOString() } : {});   // later requests must not use up the limit
    const mine = rows.filter(r => r.verdict === 'verified' && r.ts <= request.ts && (r.runId ?? null) === (request.runId ?? null)).sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
    const previous = mine.find(r => r.route === 'checkout' && r.ts < request.ts && r.codes?.includes('reservation_ok'))?.ts ?? '';
    const pages = new Map();
    for (const r of mine) {
      if (r.route !== 'browse') continue;
      for (const pageId of r.pageIds ?? []) {
        if (!pages.has(pageId)) pages.set(pageId, { pageId, sincePrevious: r.ts >= previous });
        pages.get(pageId).firstRead = r.ts;   // the oldest row comes last
      }
    }
    return { pages: [...pages.values()], checkouts: mine.filter(r => r.route === 'checkout'), truncated };
  }
  /** When not all can be looked at: pages of the shop that is paid, then flagged ones, then the newest, so that many harmless pages
   *  hide neither. Reads the rows of the newest PAGE_LOOKUPS. Without the page classifier the newest go first, as in v2. */
  async _inOrder(pages, reservation) {
    if (!this.steer || pages.length <= this.config.maxPages) return pages;
    const known = pages.slice(0, PAGE_LOOKUPS);
    const groups = [[], [], []];
    for (let i = 0; i < known.length; i += PARALLEL_READS) {
      const some = known.slice(i, i + PARALLEL_READS);
      const rows = await Promise.all(some.map(p => this.stores.pages.get(p.pageId)));
      rows.forEach((row, n) => groups[row?.counterparty && row.counterparty === reservation?.counterparty ? 0 : isFlaggedPage(row, this.config) ? 1 : 2].push(some[n]));
    }
    return [...groups.flat(), ...pages.slice(PAGE_LOOKUPS)];
  }
  status() { return { ...this.stats }; }
}
