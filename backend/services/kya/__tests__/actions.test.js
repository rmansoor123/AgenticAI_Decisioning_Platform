// plan K2 Task 2: which policies one verification fires (pure), and the failures of its operator (rulings 12, 16).
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKyaStores } from '../stores.js';
import { KYA_ACTIONS_CONFIG, checkActionsConfig, selectKyaActions, countOperatorFailures } from '../actions.js';

const CONFIG = { ...KYA_ACTIONS_CONFIG, reviewFromLevel: 2 };   // the review level belongs to the hijack config; the caller passes it
const TS = '2026-12-24T12:00:00.000Z';
const hijack = (level, signals = []) => ({ version: 'v', level, signals, pagesRead: 0, pagesFlagged: 0, maxScore: 0, layers: [], degraded: false, judged: false });
const verification = (over = {}) => ({ verificationId: 'KVR-ABCDEFGHIJKLMNOP', checkoutId: 'CHK-ABCDEFGHIJKLMNOP', ts: TS, result: 'verified', codes: ['reservation_ok'], operatorId: 'KOP-ABCDEFGHIJKLMNOP', hijack: hijack(0), runId: null, simulated: false, ...over });
const ids = (v, operatorFailures = 0, config = CONFIG) => selectKyaActions(v, { operatorFailures }, config).map(p => p.policyId.replace('TS-KYA-', ''));
const INVALID = { result: 'invalid', codes: ['replay'] };

describe('kya-actions-v1', () => {
  it('holds the restriction window only, frozen; the review level is not in it', () => {
    expect(KYA_ACTIONS_CONFIG).toMatchObject({ version: 'kya-actions-v1', failures: 5, windowHours: 24 });
    expect(KYA_ACTIONS_CONFIG).not.toHaveProperty('reviewFromLevel');
    expect(Object.isFrozen(KYA_ACTIONS_CONFIG)).toBe(true);
    for (const bad of [null, {}, { ...KYA_ACTIONS_CONFIG, version: 'v2' }, { ...KYA_ACTIONS_CONFIG, failures: 0 }, { ...KYA_ACTIONS_CONFIG, windowHours: 1.5 }, { ...KYA_ACTIONS_CONFIG, failures: 201 }]) {
      expect(() => checkActionsConfig(bad), JSON.stringify(bad)).toThrow('kya_actions_config_invalid');
    }
  });
});

describe('selectKyaActions', () => {
  it.each([
    ['verified', 0, 0, []], ['verified', 1, 9, []], ['verified', 2, 0, ['REVIEW']], ['verified', 3, 9, ['REVIEW']],
    ['unverified', 0, 0, ['STEPUP']], ['unverified', 2, 9, ['STEPUP', 'REVIEW']],
    ['invalid', 0, 0, ['REFUSE']], ['invalid', 1, 4, ['REFUSE']], ['invalid', 3, 0, ['REFUSE', 'REVIEW']], ['invalid', 0, 5, ['REFUSE', 'RESTRICT']], ['invalid', 3, 6, ['REFUSE', 'REVIEW', 'RESTRICT']]
  ])('%s, hijack level %i, %i operator failures -> %j', (result, level, failures, expected) => {
    const codes = { verified: ['reservation_ok'], unverified: ['operator_not_active'], invalid: ['replay'] }[result];
    expect(ids(verification({ result, codes, hijack: hijack(level) }), failures)).toEqual(expected);
  });
  it('names the subject and only the codes that made each policy fire', () => {
    const v = verification({ result: 'invalid', codes: ['key_expired', 'operator_restricted', 'over_per_purchase_cap', 'unknown_key'], hijack: hijack(3, ['page_injection', 'category_outside_agent']) });
    expect(selectKyaActions(v, { operatorFailures: 5 }, CONFIG)).toEqual([
      { policyId: 'TS-KYA-REFUSE', action: 'refuse_checkout', subjectKind: 'checkout', subjectId: v.checkoutId, reasonCodes: ['key_expired', 'over_per_purchase_cap'] },
      { policyId: 'TS-KYA-REVIEW', action: 'manual_review', subjectKind: 'checkout', subjectId: v.checkoutId, reasonCodes: ['page_injection', 'category_outside_agent'] },
      { policyId: 'TS-KYA-RESTRICT', action: 'recommend_restriction', subjectKind: 'operator', subjectId: v.operatorId, reasonCodes: ['operator_failures'] }
    ]);
    const [stepUp] = selectKyaActions(verification({ result: 'unverified', codes: ['operator_not_active', 'operator_pending'] }), { operatorFailures: 0 }, CONFIG);
    expect(stepUp).toEqual({ policyId: 'TS-KYA-STEPUP', action: 'principal_confirmation', subjectKind: 'checkout', subjectId: v.checkoutId, reasonCodes: ['operator_not_active'] });
  });
  it('no operator, no restriction; no hijack assessment, no review', () => {
    expect(ids(verification({ ...INVALID, operatorId: null }), 9)).toEqual(['REFUSE']);
    expect(ids(verification({ hijack: null }))).toEqual([]);
  });
  it('throws instead of silently picking nothing: unknown result, missing review level, missing failure count', () => {
    expect(() => ids(verification({ result: 'ok' }))).toThrow('verification_invalid');
    for (const reviewFromLevel of [undefined, 0, 4, '2']) expect(() => ids(verification(), 0, { ...CONFIG, reviewFromLevel }), String(reviewFromLevel)).toThrow('kya_actions_config_invalid');
    for (const n of [undefined, NaN, -1]) expect(() => selectKyaActions(verification(), { operatorFailures: n }, CONFIG), String(n)).toThrow('operator_failures_invalid');
  });
});

describe('countOperatorFailures', () => {
  const setup = () => { const db = fakeQueryDb(); return { db, stores: createKyaStores({ getDb: () => db }) }; };
  const at = (minutesBefore) => new Date(Date.parse(TS) - minutesBefore * 60000).toISOString();
  const seed = (stores, n, over = {}) => Promise.all(Array.from({ length: n }, (_, i) => stores.verifications.put({ ...verification({ ...INVALID, ts: at(i + 1), ...over }), verificationId: `KVR-${over.tag ?? 'A'}${i}` })));
  const current = verification(INVALID);
  const count = (stores, v = current) => countOperatorFailures({ stores, verification: v, config: CONFIG });

  it('counts the current failure, which has no row yet, and the invalid ones of the same operator and run in the window', async () => {
    const { stores } = setup();
    await seed(stores, 3);
    await seed(stores, 2, { tag: 'B', result: 'verified' });
    await seed(stores, 2, { tag: 'C', result: 'unverified' });
    await seed(stores, 2, { tag: 'D', operatorId: 'KOP-BBBBBBBBBBBBBBBB' });
    await seed(stores, 2, { tag: 'E', ts: at(24 * 60 + 1) });
    await seed(stores, 2, { tag: 'F', runId: 'KSIM-1_20261224T1200', simulated: true });
    expect(await count(stores)).toEqual({ operatorFailures: 4, truncated: false });
    await seed(stores, 1, { tag: 'G', ts: at(24 * 60) });
    expect((await count(stores)).operatorFailures).toBe(5);
  });
  it('does not count the current verification twice when its row is already there', async () => {
    const { stores } = setup();
    await stores.verifications.put(current);
    expect((await count(stores)).operatorFailures).toBe(1);
  });
  it('one read of kya_verifications, at most 200 failures, and says when there were more', async () => {
    const { db, stores } = setup();
    await seed(stores, 201);
    db.calls.length = 0;
    expect(await count(stores)).toEqual({ operatorFailures: 201, truncated: true });
    expect(db.calls).toHaveLength(1);
    expect(JSON.stringify(db.calls[0])).toContain('kya_verifications');
  });
  it('failures do not hide behind volume: 50 of them older than 201 verified purchases still fire', async () => {
    const { stores } = setup();
    await seed(stores, 50, { ts: at(600) });
    await seed(stores, 201, { tag: 'B', result: 'verified', codes: ['reservation_ok'] });
    const { operatorFailures, truncated } = await count(stores);
    expect({ operatorFailures, truncated }).toEqual({ operatorFailures: 51, truncated: false });
    expect(ids(current, operatorFailures)).toEqual(['REFUSE', 'RESTRICT']);
  });
  it('reads nothing unless the result is invalid and names an operator: a key ref is never resolved to one', async () => {
    const { db, stores } = setup();
    for (const v of [verification(), verification({ result: 'unverified', codes: ['unknown_key'] }), verification({ ...INVALID, operatorId: null, keyRef: 'KKY-ABCDEFGHIJKLMNOP' })]) expect(await count(stores, v)).toEqual({ operatorFailures: 0, truncated: false });
    expect(db.calls).toEqual([]);
  });
  it('request rows never count: an outsider can replay a principal statement, which logs `invalid` under the operator', async () => {
    const { db, stores } = setup();
    for (let i = 0; i < 9; i++) await stores.requests.put({ requestId: `KRQ-${i}`, ts: at(i + 1), route: 'revoke_mandate', verdict: 'invalid', codes: ['statement_replay'], operatorId: current.operatorId });
    db.calls.length = 0;
    const { operatorFailures } = await count(stores);
    expect(operatorFailures).toBe(1);
    expect(ids(current, operatorFailures)).toEqual(['REFUSE']);
    expect(JSON.stringify(db.calls)).not.toContain('kya_requests');
  });
  it('a failed read is thrown: the caller retries', async () => {
    const stores = { verifications: { listByOperatorSince: async () => { throw Object.assign(new Error('x'), { code: 'kya_store_timeout' }); } } };
    await expect(count(stores)).rejects.toMatchObject({ code: 'kya_store_timeout' });
  });
});
