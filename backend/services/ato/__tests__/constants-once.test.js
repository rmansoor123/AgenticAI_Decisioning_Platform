// Final fix m1/m2 (ruling m4 / F5): the shared ATO constants and helpers are defined once (services/ato/constants.js) and
// imported everywhere else; a restated copy would drift. Source scan over services/ato and evaluation/ato (tests excluded).
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync } from 'fs';
import { BACKEND, listSourceFiles } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { OUTCOMES, ACCOUNT_SECURITY_CASE_TYPE, VERDICT_CODE_RE, EVALUATE_EVENT_PREFIX, deepFreeze } from '../constants.js';
import { OUTCOMES as EXECUTOR_OUTCOMES, CASE_TYPE } from '../executor.js';
import { REVIEW_VERDICT_RE } from '../prevention.js';
import { EVAL_EVENT_PREFIX } from '../../../evaluation/ato/prevention-eval.js';

const CONSTANTS = path.join(BACKEND, 'services/ato/constants.js');
const files = () => [...listSourceFiles(path.join(BACKEND, 'services/ato')), ...listSourceFiles(path.join(BACKEND, 'evaluation/ato'))]
  .filter(f => f !== CONSTANTS && !f.includes(`${path.sep}__tests__${path.sep}`));
const restating = (re) => files().filter(f => re.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f));

describe('ATO constants are defined once', () => {
  it('the shared values live in constants.js and the re-exports are the same objects', () => {
    expect(OUTCOMES).toEqual(['would_have', 'flagged', 'case_opened', 'applied']);
    expect(Object.isFrozen(OUTCOMES)).toBe(true);
    expect(EXECUTOR_OUTCOMES).toBe(OUTCOMES);
    expect(CASE_TYPE).toBe(ACCOUNT_SECURITY_CASE_TYPE);
    expect(REVIEW_VERDICT_RE).toBe(VERDICT_CODE_RE);
    expect(EVAL_EVENT_PREFIX).toBe(EVALUATE_EVENT_PREFIX);
    const o = deepFreeze({ a: { b: [1] } });
    expect(Object.isFrozen(o.a.b)).toBe(true);
  });
  it('no other module restates the outcome list, the case type, the verdict grammar, the /evaluate prefix or deepFreeze', () => {
    expect(restating(/\[\s*'would_have',\s*'flagged',\s*'case_opened',\s*'applied'\s*\]/)).toEqual([]);
    expect(restating(/=\s*'account_security'/)).toEqual([]);
    expect(restating(/=\s*\/\^\[A-Z_\]\{1,20\}\$\//)).toEqual([]);
    expect(restating(/=\s*'AEV-EVAL-'/)).toEqual([]);
    expect(restating(/=\s*'ATO_RECOVERY'/)).toEqual([]);
    expect(restating(/=\s*'ato_recovery'/)).toEqual([]);
    expect(restating(/=\s*'account_recovering'/)).toEqual([]);
    expect(restating(/const deepFreeze\s*=/)).toEqual([]);
  });
  it('final fix Minor 9: shortId, isRecoveryCase and byCreatedDesc are defined once (the case queue imports them too)', () => {
    const caseQueue = path.join(BACKEND, 'services/case-queue/index.js');
    const all = [...files(), caseQueue];
    const defining = (re) => all.filter(f => re.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f));
    expect(defining(/String\(id\)\.slice\(0, 12\)/)).toEqual([]);   // the 12-char id shortener (shortId)
    expect(defining(/const isRecoveryCase\s*=/)).toEqual([]);
    expect(defining(/const byCreatedDesc\s*=\s*\(/)).toEqual([]);
    expect(defining(/const isMissingTable\s*=/)).toEqual([]);
  });
});
