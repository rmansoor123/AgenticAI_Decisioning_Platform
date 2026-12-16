// R3 / ruling 2: the payment-risk core is domain-neutral and separable.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../account-security/__tests__/helpers/import-scan.js';

const CORE = path.join(BACKEND, 'agents/core/payment-risk');
const ALLOWED = new Set(['fields.js', 'stats.js', 'event-schema.js'].map(f => path.join(BACKEND, 'agents/core/account-security', f)));
const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const outsideOf = (f) => findImports(readFileSync(f, 'utf8'))
  .map(spec => ({ f, spec, to: resolveImport(f, spec) }))
  .filter(x => x.to && !under(x.to, CORE) && !ALLOWED.has(x.to));
const outside = (files) => files.flatMap(f => outsideOf(f).map(x => `${path.relative(BACKEND, x.f)} -> ${x.spec}`));
const DOMAIN_WORDS = /buyer|seller|marketplace/i;

describe('payment-risk import boundary', () => {
  it('scans real files (not vacuous)', () => {
    expect(listSourceFiles(CORE).length).toBeGreaterThanOrEqual(4);
  });
  it('imports only Node built-ins, its own files and account-security fields/stats/event-schema', () => {
    expect(outside(listSourceFiles(CORE))).toEqual([]);
  });
  it('the check catches a services/ import, an unlisted core import, and passes an allowed helper (self-test)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'payscan-'));
    const bad = path.join(dir, 'x.js');
    writeFileSync(bad, `import a from '${path.relative(dir, path.join(BACKEND, 'services/payments/x.js'))}';`);
    expect(outsideOf(bad).map(x => x.spec)).toHaveLength(1);
    const other = path.join(dir, 'y.js');
    writeFileSync(other, `import a from '${path.relative(dir, path.join(BACKEND, 'agents/core/account-security/features.js'))}';`);
    expect(outsideOf(other)).toHaveLength(1);
    const ok = path.join(dir, 'z.js');
    writeFileSync(ok, `import { x } from '${path.relative(dir, path.join(BACKEND, 'agents/core/account-security/fields.js'))}'; import c from 'crypto';`);
    expect(outsideOf(ok)).toEqual([]);
  });
  it('never names buyers, sellers or the marketplace (.js and .json)', () => {
    const named = listSourceFiles(CORE).filter(f => DOMAIN_WORDS.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f));
    expect(named).toEqual([]);
    expect(DOMAIN_WORDS.test('const Seller = 1')).toBe(true);   // the predicate is not vacuous
  });
});
