// Plan ATO-2 ruling 19: the in-memory query db is for offline evaluation and tests only — production never runs on it.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync, existsSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { createMemoryQueryDb, fakeQueryDb } from '../memory-query-db.js';
import { fakeQueryDb as legacy } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const TARGET = path.join(BACKEND, 'evaluation/shared/memory-query-db.js');
// Fix round (review Minor 1): the legacy test-helper re-export reaches the same implementation, so it is forbidden too.
const LEGACY = path.join(BACKEND, 'agents/core/safety/__tests__/helpers/fake-query-db.js');
const FORBIDDEN = [TARGET, LEGACY];
const isTarget = (to) => FORBIDDEN.some(t => to === t || to === t.replace(/\.js$/, ''));
// Production must not import test code, nor the evaluation-only trees that wrap the in-memory db (replay, datasets).
const EVAL_ONLY = ['evaluation/shared', 'evaluation/ato', 'evaluation/payments', 'evaluation/kya'].map(d => path.join(BACKEND, d));
const isTestOrEvalOnly = (to) => to.split(path.sep).includes('__tests__') || EVAL_ONLY.some(d => to === d || to.startsWith(d + path.sep));
const PRODUCTION_DIRS = ['agents', 'services', 'gateway'];
const asFile = (to) => (/\.(m?js|json)$/.test(to) ? to : `${to}.js`);

/** Every production file whose static import closure reaches a forbidden module (memoised DFS). */
function transitiveHits(files) {
  const memo = new Map();
  const reaches = (f, stack) => {
    if (isTarget(f)) return true;
    if (memo.has(f)) return memo.get(f);
    if (stack.has(f) || !existsSync(f)) return false;
    stack.add(f);
    const hit = findImports(readFileSync(f, 'utf8')).some(s => { const to = resolveImport(f, s); return to ? reaches(asFile(to), stack) : false; });
    stack.delete(f);
    memo.set(f, hit);
    return hit;
  };
  return files.filter(f => reaches(f, new Set()));
}

describe('memory-query-db', () => {
  it('is one implementation (the old helper path re-exports it)', () => {
    expect(existsSync(TARGET)).toBe(true);
    expect(legacy).toBe(fakeQueryDb);
    expect(createMemoryQueryDb).toBe(fakeQueryDb);
  });
  it('recordCalls: false keeps calls empty; the default records them', async () => {
    const quiet = createMemoryQueryDb({ recordCalls: false });
    await quiet.insert('t', 'id', 'a', { x: 1 });
    await quiet.query('t', "data->>'x' = ?", [1], 10);
    expect(quiet.calls).toEqual([]);
    const loud = createMemoryQueryDb();
    await loud.getById('t', 'id', 'a');
    expect(loud.calls).toEqual([{ op: 'getById', table: 't' }]);
  });
  it('no module under backend/agents, backend/services or backend/gateway imports it', () => {
    const files = PRODUCTION_DIRS.flatMap(d => listSourceFiles(path.join(BACKEND, d)));
    expect(files.length).toBeGreaterThan(200);
    const hits = files.filter(f => findImports(readFileSync(f, 'utf8')).some(s => isTarget(resolveImport(f, s))));
    expect(hits.map(f => path.relative(BACKEND, f))).toEqual([]);
    // self-test: the scanner would catch such an import
    expect(findImports("import { createMemoryQueryDb } from '../../evaluation/shared/memory-query-db.js';").some(s => isTarget(resolveImport(path.join(BACKEND, 'services/ato/x.js'), s)))).toBe(true);
  });
  it('no production module imports it through the legacy re-export, test code or the evaluation-only trees, even transitively', () => {
    const files = PRODUCTION_DIRS.flatMap(d => listSourceFiles(path.join(BACKEND, d)));
    expect(files.length).toBeGreaterThan(200);
    const direct = files.flatMap(f => findImports(readFileSync(f, 'utf8')).filter(s => { const to = resolveImport(f, s); return to && (isTarget(to) || isTestOrEvalOnly(to)); }).map(s => `${path.relative(BACKEND, f)} -> ${s}`));
    expect(direct).toEqual([]);
    expect(transitiveHits(files).map(f => path.relative(BACKEND, f))).toEqual([]);
    // self-tests: each rule fires on the import it exists for
    const from = path.join(BACKEND, 'services/ato/x.js');
    const resolved = (src) => findImports(src).map(s => resolveImport(from, s));
    expect(resolved("import { fakeQueryDb } from '../../agents/core/safety/__tests__/helpers/fake-query-db.js';").some(isTarget)).toBe(true);
    expect(resolved("import { x } from '../../agents/core/account-security/__tests__/helpers/import-scan.js';").some(isTestOrEvalOnly)).toBe(true);
    expect(resolved("import { replayPlan } from '../../evaluation/ato/replay.js';").some(isTestOrEvalOnly)).toBe(true);
    expect(resolved("import { MemoryNonceStore } from '../../evaluation/kya/memory-nonce-store.js';").some(isTestOrEvalOnly)).toBe(true);
    expect(resolved("import { a } from '../../evaluation/safety/lab-reports.js';").some(isTestOrEvalOnly)).toBe(false);
    // the closure walk reaches the db through a chain (replay.js imports it; a module importing replay.js is caught)
    expect(transitiveHits([path.join(BACKEND, 'evaluation/ato/replay.js'), path.join(BACKEND, 'evaluation/ato/datasets.js')])).toHaveLength(2);
    expect(resolved("import { MemoryCounterStore } from '../../evaluation/shared/memory-counter-store.js';").some(isTestOrEvalOnly)).toBe(true);
    expect(transitiveHits([path.join(BACKEND, 'services/ato/ingestion.js')])).toEqual([]);
  });
  it('no production module reaches the in-memory doubles of the counter store or the payments graph, even transitively (plan P4 Task 8)', () => {
    const doubles = ['evaluation/shared/memory-counter-store.js', 'evaluation/payments/memory-pay-graph.js'].map(f => path.join(BACKEND, f));
    for (const d of doubles) expect(existsSync(d)).toBe(true);
    const isDouble = (to) => doubles.some(t => to === t || to === t.replace(/\.js$/, ''));
    const files = PRODUCTION_DIRS.flatMap(d => listSourceFiles(path.join(BACKEND, d)));
    expect(files.length).toBeGreaterThan(200);
    const memo = new Map();
    const reaches = (f, stack) => {
      if (isDouble(f)) return true;
      if (memo.has(f)) return memo.get(f);
      if (stack.has(f) || !existsSync(f)) return false;
      stack.add(f);
      const hit = findImports(readFileSync(f, 'utf8')).some(s => { const to = resolveImport(f, s); return to ? reaches(asFile(to), stack) : false; });
      stack.delete(f);
      memo.set(f, hit);
      return hit;
    };
    expect(files.filter(f => reaches(f, new Set())).map(f => path.relative(BACKEND, f))).toEqual([]);
    // self-test: the walk catches a module that imports the graph double
    const from = path.join(BACKEND, 'services/payments/x.js');
    expect(findImports("import { MemoryPayGraph } from '../../evaluation/payments/memory-pay-graph.js';").map(s => resolveImport(from, s)).some(isDouble)).toBe(true);
    expect(reaches(path.join(BACKEND, 'services/payments/campaigns/service.js'), new Set())).toBe(false);
  });
  it('names itself in its errors (not the old helper name)', async () => {
    await expect(createMemoryQueryDb().query('t', 'foo = ?', [1], 10)).rejects.toThrow(/^memory-query-db: unsupported clause "foo = \?"$/);
  });
});
