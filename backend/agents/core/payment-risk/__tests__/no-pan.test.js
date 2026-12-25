// R2 / ruling 3: no 13-19 digit Luhn-valid string in any file this phase adds (code, tests, fixtures, configs, reports).
import { describe, it, expect } from 'vitest';
import path from 'path';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { BACKEND } from '../../account-security/__tests__/helpers/import-scan.js';
import { luhnValid, PAN_RUN_RE } from '../pan-guard.js';
import { withCheckDigit } from './helpers/luhn.js';

const ROOT = path.resolve(BACKEND, '..');
const SCOPE = [
  'backend/agents/core/payment-risk', 'backend/services/payments', 'backend/evaluation/payments',
  'src/components/payments', 'src/pages/payments',
  'backend/shared/common/migrations/026-payments-checkout.js', 'backend/shared/common/migrations/026-payments-checkout.pg.sql',
  'backend/shared/common/migrations/027-payments-prevention.js', 'backend/shared/common/migrations/027-payments-prevention.pg.sql',
  'backend/shared/common/migrations/028-payments-disputes.js', 'backend/shared/common/migrations/028-payments-disputes.pg.sql',
  'backend/shared/common/migrations/029-payments-intelligence.js', 'backend/shared/common/migrations/029-payments-intelligence.pg.sql',
  'backend/ml-training/payments', 'src/components/payments/intelligence',
  'backend/agents/core/private-agent-view.js'
].map(p => path.join(ROOT, p));
const EXT = /\.(m?js|jsx|json|sql|md)$/;

function walk(p, out = []) {
  if (!existsSync(p)) return out;
  if (statSync(p).isFile()) { if (EXT.test(p)) out.push(p); return out; }
  for (const name of readdirSync(p)) if (name !== 'node_modules') walk(path.join(p, name), out);
  return out;
}
export function luhnRuns(text) {
  const hits = [];
  for (const m of String(text).matchAll(PAN_RUN_RE)) {
    // A1: the fractional part of a decimal (preceded by `\d.`) is not a card number (e.g. 1-20/29 = 0.3103448275862069 is Luhn-valid)
    if (/^\d\./.test(String(text).slice(Math.max(0, m.index - 2), m.index))) continue;
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) hits.push(digits.length);
  }
  return hits;
}

describe('no PAN in the payments code base', () => {
  it('the scanner finds a Luhn-valid run, spaced or not, and ignores timestamps and short runs (self-test)', () => {
    const pan = withCheckDigit('5' + '3'.repeat(14));
    expect(luhnRuns(`const x = '${pan}';`)).toEqual([16]);
    expect(luhnRuns(pan.replace(/(\d{4})(?=\d)/g, '$1 '))).toEqual([16]);
    expect(luhnRuns(`const r = ${'0.' + pan};`)).toEqual([]);                       // A1: a decimal fraction is skipped
    expect(luhnRuns(`x.${pan}`)).toEqual([16]);                                // but a run after a letter-dot is still scanned
    expect(luhnRuns("ts: '2026-12-16T12:00:00.000Z', bin: '990001'")).toEqual([]);
  });
  it('every in-scope file is clean', () => {
    const files = SCOPE.flatMap(p => walk(p));
    expect(files.length).toBeGreaterThan(3);
    const bad = files.filter(f => luhnRuns(readFileSync(f, 'utf8')).length).map(f => path.relative(ROOT, f));
    expect(bad).toEqual([]);
  });
});
