/**
 * Shared Data Tools — utility functions for all data agents
 *
 * Provides schema introspection, safe SQL execution, statistical helpers,
 * and NL-to-SQL fallback for the data agent system.
 */

import { db_ops } from '../../shared/common/database.js';
import { rowWithoutHonestAssessment } from '../../shared/common/seller-view.js';

// ─── Schema Introspection ────────────────────────────────────────────────────

const KNOWN_TABLES = [
  'sellers', 'transactions', 'listings', 'payouts', 'ato_events',
  'shipments', 'cases', 'risk_events', 'datasets', 'pipeline_runs',
  'data_profiles', 'dead_letter_queue', 'prediction_history',
  'rule_performance', 'experiment_events', 'knowledge_entries'
];

export async function getTableSchemas() {
  const schemas = {};
  for (const table of KNOWN_TABLES) {
    try {
      const info = db_ops.raw(`PRAGMA table_info(${table})`, []);
      if (info && info.length > 0) {
        schemas[table] = {
          columns: info.map(col => ({
            name: col.name,
            type: col.type,
            notnull: !!col.notnull
          })),
          rowCount: await db_ops.count(table)
        };
      }
    } catch (_) {
      // Table may not exist — skip
    }
  }
  return schemas;
}

// ─── Safe SQL Execution ──────────────────────────────────────────────────────

const MAX_ROWS = 500;

/** Longer texts are refused before any pattern sees them: some patterns below need time that grows with the square of the length. */
const MAX_TEXT = 20_000;
const TOO_LONG = `The query or one of its parameters is longer than ${MAX_TEXT} characters`;

// The filter below stops accidents and is no wall: a query that never spells the name, such as
//   SELECT value->>'priority' FROM sellers, jsonb_each(data) WHERE key LIKE 'review%'
// passes, for all three fields. What must not be read by any means needs a database role or a view without these fields.
/** What the platform records beside the decisions of the agents and must not enter them (seller-risk): the two tables and two of the three fields. */
const NOT_FOR_AGENTS = /sellerfingerprints|sellerverifications|linkassessment|honestassessment/;
/** The third, reviewPriority, is made of two everyday words, and `needs_review, priority` are two columns: between its letters may stand comments and
 *  anything but a letter or a comma. Each lookahead keeps what it took, so the time does not explode. */
const BETWEEN = String.raw`(?:\/\*(?:(?!\*\/)[\s\S])*\*\/|--[^\n]*(?:\n|$)|[^a-z,])*`;
const REVIEW_PRIORITY = new RegExp([...'reviewpriority'].map((letter, i) => (i === 0 ? letter : `(?=(${BETWEEN}))\\${i}${letter}`)).join(''), 'i');
/** Ways to put a name together from texts that stand apart. */
const JOINS = /\|\||\b(?:concat|concat_ws|textcat|format|array_to_string|string_agg|replace|regexp_replace|translate)\b/i;
/** The texts of a query, in quotes or between dollar signs. */
const TEXTS = /'((?:[^']|'')*)'|\$(\w*)\$([\s\S]*?)\$\2\$/g;
const textsOf = (sql) => Array.from(sql.matchAll(TEXTS), ([, quoted, , dollar]) => quoted ?? dollar).join('');
const namesPriority = (text) => REVIEW_PRIORITY.test(text)
  || (JOINS.test(text) && lettersOf(textsOf(text)).includes('reviewpriority'));
/** The keyed names of outside verification; compared as written, because without the underscore they are parts of ordinary words. */
const KEYED_NAME = /(?<![a-z0-9])slv_/i;
const lettersOf = (text) => text.toLowerCase().replace(/[^a-z]/g, '');
const COMMENT = /\/\*(?:(?!\/\*|\*\/)[\s\S])*\*\/|--[^\n]*/g;
/** Ways to write a name without its letters: \u0041, \x41, \101, U&"..", chr(65). */
const HIDDEN_LETTERS = /\\u[0-9a-f]|\\x[0-9a-f]|\\[0-7]{3}|\bu&['"]|\bchr\s*\(/i;
const textsIn = (params) => (Array.isArray(params) ? params.filter(p => typeof p === 'string') : []);
/** Only the letters are compared, so quotes, upper case and 'link' || 'Assessment' change nothing; with and without comments. A parameter is a value: a comma in it separates no columns. */
function isForbiddenFor(sql, params) {
  const values = textsIn(params);
  return HIDDEN_LETTERS.test(sql) || [sql, sql.replace(COMMENT, '')].some(t => NOT_FOR_AGENTS.test(lettersOf(t)) || namesPriority(t) || KEYED_NAME.test(t))
    || [...values, values.join('')].some(t => NOT_FOR_AGENTS.test(lettersOf(t)) || lettersOf(t).includes('reviewpriority') || KEYED_NAME.test(t));
}
/** A row can still carry them inside another form (the seller as text, the pairs of a seller): by name or by their versions and values. */
const IN_ROW = /seller_fingerprints|seller_verifications|linkAssessment|honestAssessment|reviewPriority|seller-links-v|seller-honest-v|seller-priority-v|sl[kv]_[a-p]{32}/i;
const isCarrying = (row) => { try { return IN_ROW.test(JSON.stringify(row)); } catch { return false; } };
const REFUSED = 'This query asks for data that is not available to agents';

export function executeSafeSQL(sql, params = []) {
  if ([sql, ...textsIn(params)].some(t => t.length > MAX_TEXT)) return { success: false, error: TOO_LONG };
  const trimmed = sql.trim();
  const upper = trimmed.toUpperCase();

  // Reject non-SELECT statements
  if (!upper.startsWith('SELECT') && !upper.startsWith('PRAGMA') && !upper.startsWith('EXPLAIN')) {
    return { success: false, error: 'Only SELECT queries are allowed', sql };
  }

  // Reject dangerous patterns
  const forbidden = ['DROP ', 'DELETE ', 'INSERT ', 'UPDATE ', 'ALTER ', 'CREATE ', 'ATTACH '];
  for (const f of forbidden) {
    if (upper.includes(f)) {
      return { success: false, error: `Forbidden SQL keyword: ${f.trim()}`, sql };
    }
  }

  if (isForbiddenFor(trimmed, params)) return { success: false, error: REFUSED };

  // Enforce LIMIT
  let safeSql = trimmed;
  if (!upper.includes('LIMIT')) {
    safeSql = safeSql.replace(/;?\s*$/, '') + ` LIMIT ${MAX_ROWS}`;
  } else {
    // Cap existing LIMIT
    safeSql = safeSql.replace(/LIMIT\s+(\d+)/i, (_, n) => `LIMIT ${Math.min(parseInt(n), MAX_ROWS)}`);
  }

  const start = performance.now();
  try {
    const found = db_ops.raw(safeSql, params);
    const clean = (list) => (Array.isArray(list) ? list.map(rowWithoutHonestAssessment) : list);
    // nobody may be waiting for the promise, so it gives no rows instead of an error
    const rows = typeof found?.then === 'function' ? found.then(clean).then(list => (Array.isArray(list) && list.some(isCarrying) ? [] : list)) : clean(found);
    if (Array.isArray(rows) && rows.some(isCarrying)) return { success: false, error: REFUSED };
    const executionTimeMs = parseFloat((performance.now() - start).toFixed(3));
    return {
      success: true,
      rows,
      rowCount: rows.length,
      executionTimeMs,
      sql: safeSql
    };
  } catch (error) {
    return { success: false, error: error.message, sql: safeSql };
  }
}

// ─── Statistical Helpers ─────────────────────────────────────────────────────

export function computeZScores(values) {
  if (!values || values.length < 3) return [];
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / values.length;
  const stddev = Math.sqrt(variance);

  if (stddev === 0) return values.map((v, i) => ({ index: i, value: v, zScore: 0, isOutlier: false }));

  return values.map((v, i) => {
    const zScore = parseFloat(((v - mean) / stddev).toFixed(4));
    return { index: i, value: v, zScore, isOutlier: Math.abs(zScore) > 2.5 };
  });
}

export function computePSI(baseline, current, buckets = 10) {
  if (!baseline?.length || !current?.length) {
    return { psi: 0, bucketDetails: [], isDrifted: false };
  }

  const allValues = [...baseline, ...current];
  const min = Math.min(...allValues);
  const max = Math.max(...allValues);
  const step = (max - min) / buckets || 1;

  const baseHist = new Array(buckets).fill(0);
  const currHist = new Array(buckets).fill(0);

  for (const v of baseline) {
    const idx = Math.min(Math.floor((v - min) / step), buckets - 1);
    baseHist[idx]++;
  }
  for (const v of current) {
    const idx = Math.min(Math.floor((v - min) / step), buckets - 1);
    currHist[idx]++;
  }

  // Convert to proportions with smoothing
  const epsilon = 0.0001;
  const baseProp = baseHist.map(c => (c / baseline.length) + epsilon);
  const currProp = currHist.map(c => (c / current.length) + epsilon);

  let psi = 0;
  const bucketDetails = [];
  for (let i = 0; i < buckets; i++) {
    const contribution = (currProp[i] - baseProp[i]) * Math.log(currProp[i] / baseProp[i]);
    psi += contribution;
    bucketDetails.push({
      bucket: i,
      range: `${(min + i * step).toFixed(2)} - ${(min + (i + 1) * step).toFixed(2)}`,
      baselinePct: parseFloat((baseProp[i] * 100).toFixed(2)),
      currentPct: parseFloat((currProp[i] * 100).toFixed(2)),
      contribution: parseFloat(contribution.toFixed(6))
    });
  }

  psi = parseFloat(psi.toFixed(6));
  return { psi, bucketDetails, isDrifted: psi > 0.2 };
}

export function computeDistribution(values) {
  if (!values || values.length === 0) {
    return { min: 0, max: 0, mean: 0, median: 0, stddev: 0, percentiles: {}, histogram: [] };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((s, v) => s + v, 0) / n;
  const variance = sorted.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / n;
  const stddev = Math.sqrt(variance);

  const percentile = (p) => {
    const idx = (p / 100) * (n - 1);
    const lower = Math.floor(idx);
    const frac = idx - lower;
    return lower + 1 < n
      ? parseFloat((sorted[lower] * (1 - frac) + sorted[lower + 1] * frac).toFixed(4))
      : sorted[lower];
  };

  // Histogram with 10 buckets
  const min = sorted[0];
  const max = sorted[n - 1];
  const bucketSize = (max - min) / 10 || 1;
  const histogram = [];
  for (let i = 0; i < 10; i++) {
    const lo = min + i * bucketSize;
    const hi = lo + bucketSize;
    const count = sorted.filter(v => v >= lo && (i === 9 ? v <= hi : v < hi)).length;
    histogram.push({ range: `${lo.toFixed(2)}-${hi.toFixed(2)}`, count });
  }

  return {
    min: sorted[0],
    max: sorted[n - 1],
    mean: parseFloat(mean.toFixed(4)),
    median: parseFloat(percentile(50).toFixed ? percentile(50).toFixed(4) : percentile(50)),
    stddev: parseFloat(stddev.toFixed(4)),
    percentiles: {
      p10: percentile(10),
      p25: percentile(25),
      p50: percentile(50),
      p75: percentile(75),
      p90: percentile(90),
      p95: percentile(95),
      p99: percentile(99)
    },
    histogram
  };
}

// ─── NL-to-SQL Fallback ──────────────────────────────────────────────────────

const NL_PATTERNS = [
  { pattern: /top\s+(\d+)\s+sellers?\s+by\s+transaction/i, sql: (m) => `SELECT s.seller_id, s.data FROM sellers s ORDER BY s.created_at DESC LIMIT ${m[1]}` },
  { pattern: /how many (sellers|transactions|listings|payouts)/i, sql: (m) => `SELECT COUNT(*) as count FROM ${m[1]}` },
  { pattern: /show\s+(?:me\s+)?all\s+(sellers|transactions|listings|payouts)/i, sql: (m) => `SELECT * FROM ${m[1]} LIMIT 100` },
  { pattern: /seller\s+(SLR-\w+)/i, sql: (m) => `SELECT * FROM sellers WHERE seller_id = '${m[1]}'` },
  { pattern: /transaction.+amount\s*>\s*(\d+)/i, sql: (m) => `SELECT * FROM transactions WHERE CAST(json_extract(data, '$.amount') AS REAL) > ${m[1]} LIMIT 100` },
  { pattern: /risk.+score\s*>\s*(\d+)/i, sql: (m) => `SELECT * FROM sellers WHERE CAST(json_extract(data, '$.riskScore') AS REAL) > ${m[1]} LIMIT 100` },
  { pattern: /recent\s+(transactions|payouts|listings)/i, sql: (m) => `SELECT * FROM ${m[1]} ORDER BY created_at DESC LIMIT 20` },
  { pattern: /high.?risk\s+sellers?/i, sql: () => `SELECT * FROM sellers WHERE CAST(json_extract(data, '$.riskScore') AS INTEGER) > 60 LIMIT 100` },
  { pattern: /count.+by\s+status/i, sql: () => `SELECT json_extract(data, '$.status') as status, COUNT(*) as count FROM sellers GROUP BY status` },
  { pattern: /average\s+(?:transaction\s+)?amount/i, sql: () => `SELECT AVG(CAST(json_extract(data, '$.amount') AS REAL)) as avg_amount FROM transactions` },
];

export function nlToSqlFallback(question, schemas) {
  for (const { pattern, sql } of NL_PATTERNS) {
    const match = question.match(pattern);
    if (match) return sql(match);
  }

  // Generic fallback: look for table names in the question
  const qLower = question.toLowerCase();
  const tables = Object.keys(schemas || {});
  const mentioned = tables.find(t => qLower.includes(t.replace(/_/g, ' ')) || qLower.includes(t));
  if (mentioned) {
    return `SELECT * FROM ${mentioned} LIMIT 50`;
  }

  return 'SELECT * FROM sellers LIMIT 20';
}
