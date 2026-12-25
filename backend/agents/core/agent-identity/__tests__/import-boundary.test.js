// plan K1 ruling 2, spec §3 / §12: the agent-identity core is domain-neutral and separable.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { isBuiltin } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../account-security/__tests__/helpers/import-scan.js';

const CORE = path.join(BACKEND, 'agents/core/agent-identity');
const ALLOWED = new Set([
  ...['fields.js', 'stats.js', 'event-schema.js'].map(f => path.join(BACKEND, 'agents/core/account-security', f)),
  path.join(BACKEND, 'agents/core/safety/governance/canonical-json.js')
]);
const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);
/** A dynamic import whose whole argument is not one plain string literal (template, variable, concatenation). */
const COMPUTED_IMPORT = /\bimport\s*\((?!\s*(?:'[^'\n]*'|"[^"\n]*")\s*\))[^\n]*/g;
/** resolveImport is null for a non-relative specifier: only a Node built-in is allowed there. */
const isAllowed = ({ spec, to }) => (to ? under(to, CORE) || ALLOWED.has(to) : isBuiltin(spec));
function outsideOf(f) {
  const source = readFileSync(f, 'utf8');
  const computed = [...source.matchAll(COMPUTED_IMPORT)].map(m => ({ spec: m[0], to: null }));
  const literal = findImports(source.replace(COMPUTED_IMPORT, '')).map(spec => ({ spec, to: resolveImport(f, spec) }));
  return [...computed, ...literal.filter(x => !isAllowed(x))];
}
const DOMAIN_WORDS = /buyer|seller|merchant|marketplace/i;

describe('agent-identity import boundary', () => {
  it('scans real files (not vacuous)', () => expect(listSourceFiles(CORE).length).toBeGreaterThanOrEqual(4));
  it('imports only Node built-ins, its own files, account-security fields/stats/event-schema and the canonical JSON', () => {
    expect(listSourceFiles(CORE).flatMap(f => outsideOf(f).map(x => `${path.relative(BACKEND, f)} -> ${x.spec}`))).toEqual([]);
  });
  it('the check catches services/, evaluation/, the gateway and payment-risk, and passes an allowed helper (self-test)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kyacore-'));
    for (const target of ['services/kya/x.js', 'evaluation/kya/x.js', 'gateway/server.js', 'agents/core/payment-risk/hashing.js']) {
      const f = path.join(dir, `${target.replace(/\W/g, '_')}.js`);
      writeFileSync(f, `import a from '${path.relative(dir, path.join(BACKEND, target))}';`);
      expect(outsideOf(f), target).toHaveLength(1);
    }
    const ok = path.join(dir, 'ok.js');
    writeFileSync(ok, `import { isIsoTs } from '${path.relative(dir, path.join(BACKEND, 'agents/core/account-security/fields.js'))}'; import { canonicalJson } from '${path.relative(dir, path.join(BACKEND, 'agents/core/safety/governance/canonical-json.js'))}'; import c from 'crypto';`);
    expect(outsideOf(ok)).toEqual([]);
  });
  it('the check catches packages, absolute paths and computed dynamic imports, and passes built-ins (self-test)', () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'kyacore-')), 'x.js');
    const found = (source) => { writeFileSync(f, source); return outsideOf(f); };
    for (const source of [
      "import a from 'axios';", "import 'axios';", "export { a } from 'axios';", "const a = await import('axios');",
      `import a from '${path.join(BACKEND, 'services/kya/x.js')}';`,
      'const a = await import(`../../services/${name}.js`);', 'const a = await import(`axios`);',
      'const a = await import(target);', "const a = await import('./' + target);"
    ]) expect(found(source), source).toHaveLength(1);
    for (const source of [
      "import c from 'crypto';", "import c from 'node:crypto';", "import { readFile } from 'fs/promises';",
      "const c = await import('node:crypto');", 'const here = import.meta.url;'
    ]) expect(found(source), source).toEqual([]);
  });
  it('scans the K3 rules, which speak of instruments, never of cards', () => {
    const k3 = ['behaviour-features.js', 'behaviour-features.json', 'farm-detect.js', 'reputation.js'].map(f => path.join(CORE, f));
    expect(listSourceFiles(CORE)).toEqual(expect.arrayContaining(k3));
    expect(k3.filter(f => /card/i.test(readFileSync(f, 'utf8')))).toEqual([]);
  });
  it('never names buyers, sellers, merchants or the marketplace (.js and .json)', () => {
    expect(listSourceFiles(CORE).filter(f => DOMAIN_WORDS.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f))).toEqual([]);
    expect(DOMAIN_WORDS.test('const Merchant = 1')).toBe(true);
  });
});
