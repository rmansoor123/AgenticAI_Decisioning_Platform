// Plan ATO-2 ruling 19: the in-memory query db is for offline evaluation and tests only — production never runs on it.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync, existsSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { createMemoryQueryDb, fakeQueryDb } from '../memory-query-db.js';
import { fakeQueryDb as legacy } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const TARGET = path.join(BACKEND, 'evaluation/shared/memory-query-db.js');
const isTarget = (to) => to === TARGET || to === TARGET.replace(/\.js$/, '');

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
    const files = ['agents', 'services', 'gateway'].flatMap(d => listSourceFiles(path.join(BACKEND, d)));
    expect(files.length).toBeGreaterThan(200);
    const hits = files.filter(f => findImports(readFileSync(f, 'utf8')).some(s => isTarget(resolveImport(f, s))));
    expect(hits.map(f => path.relative(BACKEND, f))).toEqual([]);
    // self-test: the scanner would catch such an import
    expect(findImports("import { createMemoryQueryDb } from '../../evaluation/shared/memory-query-db.js';").some(s => isTarget(resolveImport(path.join(BACKEND, 'services/ato/x.js'), s)))).toBe(true);
  });
});
