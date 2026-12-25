// backend/evaluation/payments/paid-ledger.js
/**
 * Durable paid cap for the P4 benchmark (plan P4 ruling 18; R5). The UsdCap interface capLlmClient uses (fits / record /
 * spentUsd / maxUsd; evaluation/safety/classifier/generate-training.js:41-49) over a synchronous, fsync'd JSON ledger: every
 * record() is on disk before it returns (write to <file>.tmp, fsync, rename), so a crash or a restart continues from the
 * recorded spend. fits() refuses when this run's spend + the attempt's worst case exceeds the run cap ($1.00) or the ledger's
 * P4 total + worst case exceeds $2.00. capLlmClient reserves each attempt's worst case before the call and settles to the
 * reported usage afterwards (capped-llm.js:55-80), so the ledger never under-records an attempt.
 * A10: fits(), record(), finish() and the getters re-read the ledger file every time (never a cached document), so two live
 * instances (two configurations, or a stray second process) never overwrite each other's totalUsd with a stale copy. A
 * ledger that cannot be read makes fits() refuse (fail closed).
 */
import { openSync, writeSync, fsyncSync, closeSync, renameSync, readFileSync, mkdirSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const PAID_LEDGER_PATH = fileURLToPath(new URL('./reports/benchmark/paid-ledger.json', import.meta.url));
export const RUN_CAP_USD = 1.00;
export const P4_TOTAL_CAP_USD = 2.00;
export const LEDGER_VERSION = 'pay-paid-ledger-v1';
const RUN_ID_RE = /^PBR-[A-Za-z0-9_-]{1,60}$/;
const err = (code) => Object.assign(new Error(code), { code });
const r9 = (x) => Math.round(x * 1e9) / 1e9;

export function readLedger(file = PAID_LEDGER_PATH) {
  if (!existsSync(file)) return { version: LEDGER_VERSION, totalUsd: 0, runs: {} };
  let doc;
  try { doc = JSON.parse(readFileSync(file, 'utf8')); } catch { throw err('ledger_invalid'); }
  if (doc?.version !== LEDGER_VERSION || !Number.isFinite(doc.totalUsd) || !doc.runs || typeof doc.runs !== 'object') throw err('ledger_invalid');
  return doc;
}

function writeLedger(file, doc) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, 'w');
  try { writeSync(fd, JSON.stringify(doc, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

export class FileUsdCap {
  constructor({ file = PAID_LEDGER_PATH, runId, maxUsd = RUN_CAP_USD, totalCapUsd = P4_TOTAL_CAP_USD, now = () => new Date().toISOString(), config = null }) {
    if (!RUN_ID_RE.test(String(runId))) throw err('run_id_invalid');
    if (!(Number(maxUsd) > 0) || Number(maxUsd) > RUN_CAP_USD) throw err('run_cap_too_high');
    if (!(Number(totalCapUsd) > 0) || Number(totalCapUsd) > P4_TOTAL_CAP_USD) throw err('total_cap_too_high');
    Object.assign(this, { file, runId, maxUsd: Number(maxUsd), totalCapUsd: Number(totalCapUsd), now });
    const doc = readLedger(file);
    if (!doc.runs[runId]) {
      doc.runs[runId] = { spentUsd: 0, startedAt: now(), status: 'running', config: typeof config === 'string' ? config.slice(0, 40) : null };
      writeLedger(file, doc);
    }
  }

  /** The ledger as it is on disk now, with this run's entry (re-created at zero if someone removed it). */
  _load() {
    const doc = readLedger(this.file);
    if (!doc.runs[this.runId]) doc.runs[this.runId] = { spentUsd: 0, startedAt: this.now(), status: 'running', config: null };
    return doc;
  }

  get spentUsd() { return this._load().runs[this.runId].spentUsd; }
  get totalUsd() { return this._load().totalUsd; }

  fits(usd) {
    let doc;
    try { doc = this._load(); } catch { return false; }   // fail closed: an unreadable ledger spends nothing
    const n = Number(usd);
    if (!Number.isFinite(n)) return false;
    return r9(doc.runs[this.runId].spentUsd + n) <= this.maxUsd && r9(doc.totalUsd + n) <= this.totalCapUsd;
  }

  record(usd) {
    const doc = this._load();
    const run = doc.runs[this.runId];
    const next = Math.max(0, r9(run.spentUsd + (Number(usd) || 0)));
    doc.totalUsd = Math.max(0, r9(doc.totalUsd + (next - run.spentUsd)));
    run.spentUsd = next;
    run.updatedAt = this.now();
    writeLedger(this.file, doc);
  }

  finish(status) {
    const doc = this._load();
    doc.runs[this.runId].status = String(status).slice(0, 40);
    doc.runs[this.runId].finishedAt = this.now();
    writeLedger(this.file, doc);
  }
}
