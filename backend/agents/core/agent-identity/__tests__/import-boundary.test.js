// plan K1 ruling 2, spec §3 / §12: the agent-identity core is domain-neutral and separable.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../account-security/__tests__/helpers/import-scan.js';

const CORE = path.join(BACKEND, 'agents/core/agent-identity');
const ALLOWED = new Set([
  ...['fields.js', 'stats.js', 'event-schema.js'].map(f => path.join(BACKEND, 'agents/core/account-security', f)),
  path.join(BACKEND, 'agents/core/safety/governance/canonical-json.js')
]);
const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const outsideOf = (f) => findImports(readFileSync(f, 'utf8')).map(spec => ({ spec, to: resolveImport(f, spec) })).filter(x => x.to && !under(x.to, CORE) && !ALLOWED.has(x.to));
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
  it('never names buyers, sellers, merchants or the marketplace (.js and .json)', () => {
    expect(listSourceFiles(CORE).filter(f => DOMAIN_WORDS.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f))).toEqual([]);
    expect(DOMAIN_WORDS.test('const Merchant = 1')).toBe(true);
  });
});
