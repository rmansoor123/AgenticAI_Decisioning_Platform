// final review I1: the simulator's run header is caller-chosen and unsigned, so it counts only where KYA_SIM_RUN_TAGS is exactly
// `true`. Off (the default): every row is real, so a company cannot mark itself simulated and come back past its suspension.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { startKyaServices } from '../boot.js';
import { setKyaRuntime } from '../runtime.js';
import { runTagsEnabled } from '../ingress.js';
import { operatorIdFor } from '../ids.js';
import { startKyaWorld, APPLICATION, RUN } from './helpers/kya-world.js';

const A = { reviewerId: 'rev-a' }; const B = { reviewerId: 'rev-b' };
let w;
afterEach(async () => { await w?.close(); w = null; });
/** One application of the same company under a root key of its own. */
async function apply(label, run) {
  const key = testKey(label); const opId = operatorIdFor(key.keyid);
  const r = await w.send('POST', '/api/kya/agent/operators/apply', { key, opId, run, body: { ...APPLICATION, rootKey: key.publicJwk } });
  expect(r.codes).toEqual(['operator_pending']);
  return { opId, row: await w.stores.operators.get(opId), log: await w.stores.requests.get(r.requestId) };
}
const activate = (operatorId, reviewer) => w.registry.activateOperator({ operatorId, reasonCode: 'kyb_verified', reviewer });
const suspend = (operatorId) => w.registry.suspendOperator({ operatorId, reasonCode: 'abuse_reports', reviewer: A });

describe('the run header', () => {
  it('off (the default): ignored, every row is real', async () => {
    w = await startKyaWorld({ simRunTags: null });
    const { row, log } = await apply('tag-off-1', RUN);
    expect(row).toMatchObject({ runId: null, simulated: false });
    expect(log).toMatchObject({ runId: null, simulated: false });
    expect(await w.stores.keys.get(testKey('tag-off-1').keyid)).toMatchObject({ runId: null, simulated: false });
    const unknown = await w.send('GET', '/api/kya/agent/whoami', { key: testKey('tag-off-nobody'), opId: row.operatorId, run: RUN });
    expect(await w.stores.requests.get(unknown.requestId)).toMatchObject({ codes: ['unknown_key'], runId: null, simulated: false });
    expect(w.produced.some(e => e.value.simulated || e.value.runId)).toBe(false);
    expect(w.runtime.verifier.status().simRunTags).toBe(false);
  });
  it('off: a suspended company that had tagged itself cannot return with one reviewer', async () => {
    w = await startKyaWorld({ simRunTags: false });
    const first = await apply('evil-root-1', RUN);
    expect(await activate(first.opId, A)).toMatchObject({ status: 'active' });
    await suspend(first.opId);
    const second = await apply('evil-root-2', null);
    expect(await activate(second.opId, A)).toEqual({ status: 'pending', pendingSecondReview: true });
    await expect(activate(second.opId, A)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    expect(await activate(second.opId, B)).toMatchObject({ status: 'active' });
  });
  it('on: rows carry the run, and a simulated suspension counts only within its own run', async () => {
    w = await startKyaWorld({ simRunTags: true });
    const first = await apply('sim-root-1', RUN);
    expect(first.row).toMatchObject({ runId: RUN, simulated: true });
    expect(first.log).toMatchObject({ runId: RUN, simulated: true });
    await activate(first.opId, A);
    await suspend(first.opId);
    expect(await activate((await apply('sim-root-2', RUN)).opId, A)).toMatchObject({ pendingSecondReview: true });
    expect(await activate((await apply('sim-root-3', null)).opId, A)).toMatchObject({ status: 'active' });
    expect(w.runtime.verifier.status().simRunTags).toBe(true);
  });
});

describe('KYA_SIM_RUN_TAGS', () => {
  beforeEach(() => setKyaRuntime(null));
  it('is on for exactly "true"; shown by the verifier and logged once at boot', async () => {
    for (const [value, on] of [[undefined, false], ['', false], ['1', false], ['TRUE', false], [' true', false], ['false', false], ['true', true]]) {
      expect(runTagsEnabled({ KYA_SIM_RUN_TAGS: value }), String(value)).toBe(on);
      setKyaRuntime(null);
      const lines = [];
      const rt = await startKyaServices({ env: { KYA_HASH_KEY: 'ab'.repeat(32), KYA_SIM_RUN_TAGS: value }, getDb: () => fakeQueryDb(), getStreaming: async () => null, getStreamingBackendType: () => 'memory', getRedis: () => null, isRedisAvailable: () => false, log: (m) => lines.push(m) });
      expect(rt.verifier.status().simRunTags).toBe(on);
      expect(lines.filter(l => l.includes(`simulator run tags ${on ? 'ON' : 'off'}`))).toHaveLength(1);
    }
  });
});
