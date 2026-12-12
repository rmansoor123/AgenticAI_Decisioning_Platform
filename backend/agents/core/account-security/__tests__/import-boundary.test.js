// R7 / spec §13: the account-security core is domain-neutral and separable; the safety core never imports services/evaluation.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { BACKEND, listSourceFiles, findImports, resolveImport } from './helpers/import-scan.js';

const CORE = path.join(BACKEND, 'agents/core/account-security');
const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const violations = (files, forbidden) => files.flatMap(f => findImports(readFileSync(f, 'utf8'))
  .map(spec => ({ f, spec, to: resolveImport(f, spec) }))
  .filter(x => x.to && forbidden.some(d => under(x.to, d)))
  .map(x => `${path.relative(BACKEND, x.f)} -> ${x.spec}`));

describe('import boundaries', () => {
  it('the violations wiring flags a violating fixture and passes a clean one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'impscan-'));
    const forbidden = [path.join(BACKEND, 'services')];
    const fake = (src) => { const f = path.join(dir, 'f.js'); writeFileSync(f, src); return f; };
    const toServices = path.relative(dir, path.join(BACKEND, 'services/ato/x.js'));
    expect(violations([fake(`import x from '${toServices}';`)], forbidden)).toHaveLength(1);
    expect(violations([fake("import y from './ok.js';\nimport c from 'crypto';")], forbidden)).toEqual([]);
  });

  it('the scanner finds static, dynamic and side-effect imports and resolves them (not vacuous)', () => {
    const src = "import a from '../../../services/x.js';\nimport '../y.js';\nconst b = await import('../../../evaluation/z.js');\nexport { c } from './c.js';";
    expect(findImports(src)).toEqual(['../../../services/x.js', '../y.js', '../../../evaluation/z.js', './c.js']);
    expect(resolveImport(path.join(CORE, 'a.js'), '../../../services/x.js')).toBe(path.join(BACKEND, 'services/x.js'));
    expect(resolveImport(path.join(CORE, 'a.js'), 'crypto')).toBeNull();
  });

  it('account-security imports nothing from services/, evaluation/, gateway/, agents/specialized/ or shared/synthetic-data/', () => {
    const files = listSourceFiles(CORE);
    expect(files.length).toBeGreaterThanOrEqual(8);
    const forbidden = ['services', 'evaluation', 'gateway', 'agents/specialized', 'shared/synthetic-data'].map(p => path.join(BACKEND, p));
    expect(violations(files, forbidden)).toEqual([]);
  });

  it('account-security never names the seller domain (keeps the core reusable)', () => {
    const named = listSourceFiles(CORE).filter(f => /seller/i.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f));
    expect(named).toEqual([]);
  });

  it('agents/core/safety imports nothing from services/ or evaluation/', () => {
    const files = listSourceFiles(path.join(BACKEND, 'agents/core/safety'));
    expect(files.length).toBeGreaterThan(20);
    expect(violations(files, ['services', 'evaluation'].map(p => path.join(BACKEND, p)))).toEqual([]);
  });
});
