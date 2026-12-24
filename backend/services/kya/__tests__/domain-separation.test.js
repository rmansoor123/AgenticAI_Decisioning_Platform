// plan K1 R2 / ruling 2: Payments behaviour cannot change through KYA — no KYA module (tests included) imports Payments code
// and no Payments module imports KYA code. The gateway composes both and is the only file allowed to import each.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readdirSync, readFileSync, statSync, existsSync } from 'fs';
import { BACKEND, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const KYA = ['services/kya', 'agents/core/agent-identity', 'evaluation/kya'].map(d => path.join(BACKEND, d));
const PAY = ['services/payments', 'agents/core/payment-risk', 'evaluation/payments'].map(d => path.join(BACKEND, d));
const under = (p, dirs) => dirs.some(d => p === d || p.startsWith(d + path.sep));
function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (n === 'node_modules') continue;
    if (statSync(p).isDirectory()) walk(p, out); else if (/\.(m?js|json)$/.test(n)) out.push(p);
  }
  return out;
}
const hits = (from, to) => from.flatMap(dir => walk(dir)).flatMap(f => findImports(readFileSync(f, 'utf8')).map(s => ({ f, to: resolveImport(f, s) })).filter(x => x.to && under(x.to, to)).map(x => `${path.relative(BACKEND, x.f)} -> ${path.relative(BACKEND, x.to)}`));

describe('Payments and KYA are separate', () => {
  it('scans real files on both sides (not vacuous)', () => {
    expect(KYA.flatMap(d => walk(d)).length).toBeGreaterThan(10);
    expect(PAY.flatMap(d => walk(d)).length).toBeGreaterThan(50);
  });
  it('no KYA file imports Payments code', () => expect(hits(KYA, PAY)).toEqual([]));
  it('no Payments file imports KYA code', () => expect(hits(PAY, KYA)).toEqual([]));
});
