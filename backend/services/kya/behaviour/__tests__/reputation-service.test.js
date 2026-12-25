// plan K3 Task 4 (rulings R8, R9, R12): only the operator's own failures count, each once; the summary never overwrites an
// analyst's decision; a low score recommends, once a day, and changes nothing else.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { k3World } from '../../__tests__/helpers/k3-world.js';
import { OPERATOR, AGENT, RUN, NOW } from '../../__tests__/helpers/k2-world.js';
import { KYA_POLICY_IDS } from '../../policies/kya-pack.js';
import { MANDATE_CODES } from '../../../../agents/core/agent-identity/verification.js';
import { behaviourIdFor } from '../ids.js';
import { newRequestId, checkoutIdFor } from '../../ids.js';
import { findImports, resolveImport } from '../../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const DAY = 24 * 3600e3;
const iso = (ms) => new Date(ms).toISOString();
const TAGS = { runId: RUN, simulated: true };
const events = (w) => w.rows('kya_reputation_events');
const REP = { state: 'rated', score: 50, reasons: [{ code: 'rep_dispute_lost', points: 50, count: 7 }], version: 'kya-reputation-v1', computedAt: iso(NOW) };
/** `n` observed checkouts, so that the operator is rated. */
async function observed(w, n = 25, ts = NOW - 3600e3) {
  for (let i = 0; i < n; i++) { const requestId = newRequestId(); await w.k3.stores.behaviour.put({ behaviourId: behaviourIdFor(requestId), requestId, checkoutId: checkoutIdFor(requestId), ts: iso(ts), operatorId: OPERATOR, ...TAGS }); }
}
/** A ledger that makes the score 0. */
async function ruin(w) { for (let d = 0; d < 12; d++) for (let i = 0; i < 3; i++) await w.reputation.record({ operatorId: OPERATOR, code: 'rep_dispute_lost', sourceType: 'dispute', sourceId: `PDS-${'abcdefghijkl'[d]}${'abc'[i]}${'a'.repeat(18)}`, ts: iso(w.clock() - d * DAY), ...TAGS }); }

describe('the ledger', () => {
  it('one source, one event', async () => {
    const w = await k3World(); const e = { operatorId: OPERATOR, code: 'rep_hijack_incident', sourceType: 'verification', sourceId: 'KVR-AAAAAAAAAAAAAAAA', ts: iso(NOW), ...TAGS };
    expect([await w.reputation.record(e), await w.reputation.record({ ...e, ts: iso(NOW + 5) })]).toEqual(['recorded', 'known']);
    expect(events(w)).toEqual([{ eventId: expect.stringMatching(/^KRE-[A-P]{16}$/), ...e, weight: 3, version: 'kya-reputation-v1' }]);
    await expect(w.reputation.record({ ...e, code: 'rep_made_up' })).rejects.toThrow('reputation_code_unknown');
  });
  it('a hijacked purchase and a purchase outside the mandate count, from the observers slot, once', async () => {
    const w = await k3World();
    const over = await w.make({ amountCents: 9999 });
    expect(events(w)).toMatchObject([{ code: 'rep_mandate_violation', operatorId: OPERATOR, sourceType: 'verification', weight: 4 }]);
    const v = await w.verification.byRequest((await w.make()).requestId);
    await w.reputation.onVerification({ verification: { ...v, hijack: { ...v.hijack, level: 3 } }, request: {} });
    await w.reputation.onVerification({ verification: { ...v, hijack: { ...v.hijack, level: 3 }, decision: 'duplicate', verificationId: 'KVR-BBBBBBBBBBBBBBBB' }, request: {} });
    await w.reputation.onVerification({ verification: await w.verification.byRequest(over.requestId), request: {} });
    expect(events(w).map(e => e.code).sort()).toEqual(['rep_hijack_incident', 'rep_mandate_violation']);
    expect(w.verification.status().observersFailed).toBe(0);
  });
  it('of the mandate codes only the six that are the agent\'s own act count (S20)', async () => {
    const w = await k3World(); const v = await w.verification.byRequest((await w.make({ amountCents: 9999 })).requestId);
    const counted = [];
    for (const [i, code] of MANDATE_CODES.entries()) {
      const n = events(w).length;
      await w.reputation.onVerification({ verification: { ...v, codes: [code], verificationId: `KVR-${'ABCDEFGHIJKLMNOP'[i].repeat(16)}` }, request: {} });
      if (events(w).length > n) counted.push(code);
    }
    expect(MANDATE_CODES.length).toBeGreaterThan(9);
    expect(counted.sort()).toEqual(['category_out_of_scope', 'counterparty_out_of_scope', 'cumulative_cap_exceeded', 'mandate_expired', 'mandate_revoked', 'over_per_purchase_cap']);
  });
  it('a lost event is made up for by the tick', async () => {
    const w = await k3World(); const observers = w.verification.observers.splice(0);
    await w.make({ amountCents: 9999 });
    expect(events(w)).toEqual([]);
    w.verification.observers.push(...observers);
    await w.reputation.tick(); await w.reputation.tick();
    expect(events(w)).toMatchObject([{ code: 'rep_mandate_violation' }]);
  });
});

describe('a dead key', () => {
  const KEY = { keyId: 'thumb-1', keyRef: 'KKY-AAAAAAAAAAAAAAAA', role: 'agent', operatorId: OPERATOR, agentId: AGENT, status: 'revoked', revokedAt: iso(NOW - 3600e3), ...TAGS };
  /** The row the verifier writes: refused before the nonce was claimed, so without an operator. */
  const use = (w, { created = NOW, nonce = 'a', code = 'key_revoked', ...row } = {}) => w.make({ row: { verdict: 'invalid', codes: [code], keyId: KEY.keyId, keyRef: KEY.keyRef, operatorId: null, agentId: null, mandateId: null, reservationId: null, nonceHash: `kno_${nonce.repeat(32)}`, created: Math.floor(created / 1000), ...row } });
  it('used after it died counts for its operator; a copy of that request adds nothing, however often it is sent', async () => {
    const w = await k3World(); await w.stores.keys.put(KEY);
    for (let i = 0; i < 50; i++) await use(w);
    expect(events(w)).toMatchObject([{ code: 'rep_dead_key_used', operatorId: OPERATOR, sourceType: 'verification' }]);
    await use(w, { nonce: 'b' });
    expect(events(w)).toHaveLength(2);
    await w.reputation.tick();
    expect(events(w)).toHaveLength(2);
  });
  it('a request signed while the key lived, a failed signature and a key of nobody count for nothing', async () => {
    const w = await k3World(); await w.stores.keys.put(KEY);
    await use(w, { created: NOW - 7200e3 });
    await use(w, { keyRef: null, code: 'signature_invalid' });
    await use(w, { keyRef: null });
    await use(w, { keyRef: 'KKY-BBBBBBBBBBBBBBBB' });
    await use(w, { keyId: 'thumb-unknown' });
    await use(w, { nonceHash: null });
    const v = await w.verification.byRequest((await w.make({ amountCents: 9999, row: { keyRef: null } })).requestId);   // no valid signature on record
    expect(v).toMatchObject({ mandateCheck: 'out_of_scope', operatorId: OPERATOR });
    expect(events(w)).toEqual([]);
  });
  it.each([['key_expired', 'validTo'], ['key_rotated_out', 'overlapUntil']])('%s goes by %s', async (code, field) => {
    const w = await k3World(); await w.stores.keys.put({ ...KEY, revokedAt: null, [field]: iso(NOW - 1000) });
    await use(w, { code }); await use(w, { code, nonce: 'c', created: NOW - 2000 });
    expect(events(w)).toHaveLength(1);
  });
});

describe('lost disputes', () => {
  const dispute = (c, over = {}) => ({ disputeId: `PDS-${'p'.repeat(20)}`, checkoutId: c.checkoutId, state: 'lost', openedAt: iso(NOW - DAY), outcome: { at: iso(NOW - 3600e3) }, runId: RUN, simulated: true, ...over });
  const put = (w, c, d = {}, checkout = {}) => Promise.all([
    w.db.insert('pay_disputes', 'dispute_id', d.disputeId ?? `PDS-${'p'.repeat(20)}`, dispute(c, d)), w.db.insert('pay_checkouts', 'checkout_id', c.checkoutId, { checkoutId: c.checkoutId, agentRequestRef: c.requestId, runId: RUN, ...checkout })
  ]);
  it('on a verified agent checkout count once; the tables of Payments are only read', async () => {
    const w = await k3World(); await put(w, await w.make());
    const writes = ['insert', 'update', 'delete'].map(op => vi.spyOn(w.db, op));
    await w.reputation.tick(); await w.reputation.tick();
    expect(events(w)).toMatchObject([{ code: 'rep_dispute_lost', operatorId: OPERATOR, sourceType: 'dispute', sourceId: `PDS-${'p'.repeat(20)}`, ts: iso(NOW - 3600e3), weight: 8 }]);
    expect(writes.flatMap(s => s.mock.calls.map(([t]) => t)).filter(t => t.startsWith('pay_'))).toEqual([]);
  });
  it('one that cannot be recorded does not hold up the others', async () => {
    const w = await k3World(); await put(w, await w.make(), { disputeId: 'PDS-ODD' }); await put(w, await w.make());
    await w.reputation.tick();
    expect(events(w)).toMatchObject([{ sourceId: `PDS-${'p'.repeat(20)}` }]);
    expect(w.reputation.status()).toMatchObject({ failed: 1, lastFailureCode: 'field_invalid' });
  });
  it('any number that cannot be recorded, or not now, does not hold up a later one', async () => {
    for (const how of ['malformed', 'unreadable']) {
      const w = await k3World(); const bad = new Set();
      for (let i = 0; i < 12; i++) {
        if (i === 6) await put(w, await w.make(), { disputeId: `PDS-${'p'.repeat(20)}` });   // more of the bad ones on either side than a pass bears
        const c = await w.make(); bad.add(c.checkoutId); await put(w, c, { disputeId: how === 'malformed' ? `PDS-ODD${i}` : `PDS-${'abcdefghijkl'[i].repeat(20)}` });
      }
      const getById = w.db.getById.bind(w.db);
      if (how === 'unreadable') w.db.getById = (t, pk, id, ...a) => (t === 'pay_checkouts' && bad.has(id) ? Promise.reject(Object.assign(new Error('x'), { code: 'ECONNRESET' })) : getById(t, pk, id, ...a));
      for (let i = 0; i < 4; i++) await w.reputation.tick();
      expect(events(w).map(e => e.sourceId), how).toEqual([`PDS-${'p'.repeat(20)}`]);
      if (how === 'malformed') expect(w.reputation.status()).toMatchObject({ failed: 12, lastFailureCode: 'field_invalid' });   // each told once
    }
  });
  it.each([
    ['not lost', { state: 'won' }], ['too old', { openedAt: iso(NOW - 91 * DAY) }], ['refused by Payments', { refused: 'x' }], ['of another run', { runId: 'KSIM-9_b' }],
    ['without the reference', {}, { agentRequestRef: undefined }], ['with the reference of another checkout', {}, { agentRequestRef: 'KRQ-PPPPPPPPPPPPPPPP' }]
  ])('%s: nothing', async (_n, d, checkout) => {
    const w = await k3World(); await put(w, await w.make(), d, checkout); await w.reputation.tick();
    expect(events(w)).toEqual([]);
    expect(w.reputation.status().failed).toBe(0);
  });
  it('on a checkout KYA had not verified: nothing', async () => {
    const w = await k3World(); await put(w, await w.make({ row: { verdict: 'unverified', codes: ['replay_check_unavailable'], reservationId: null } })); await w.reputation.tick();
    expect(events(w)).toEqual([]);
  });
});

describe('the summary', () => {
  it('unrated below 20 checkouts, then rated; decay is followed without new events', async () => {
    const w = await k3World(); await ruin(w); await observed(w, 19);
    expect(await w.reputation.recompute(OPERATOR)).toMatchObject({ state: 'unrated', score: null });
    await observed(w, 1);
    expect(await w.reputation.recompute(OPERATOR)).toMatchObject({ state: 'rated', score: 0, version: 'kya-reputation-v1' });
    w.advance(60 * DAY);
    await w.reputation.tick();
    expect((await w.stores.operators.get(OPERATOR)).reputation).toMatchObject({ state: 'rated', score: expect.any(Number), computedAt: iso(NOW + 60 * DAY) });
    expect((await w.stores.operators.get(OPERATOR)).reputation.score).toBeGreaterThan(0);
  });
  it('an analyst\'s suspension at the same time is kept, with its history and pending approval, whoever comes first', async () => {
    for (const first of ['reputation', 'analyst']) {
      const w = await k3World(); const op = { ...(await w.stores.operators.get(OPERATOR)), history: [{ action: 'approve' }], pendingApproval: { by: 'a' }, updatedAt: iso(NOW - DAY) };
      await w.stores.operators.put(op);
      const suspend = () => w.registry.withLock(OPERATOR, async () => { const o = await w.stores.operators.get(OPERATOR); await w.stores.operators.update({ ...o, status: 'suspended', history: [...o.history, { action: 'suspend' }], updatedAt: iso(NOW) }); });
      const record = () => w.registry.recordReputation(OPERATOR, REP);
      await Promise.all(first === 'reputation' ? [record(), suspend()] : [suspend(), record()]);
      expect(await w.stores.operators.get(OPERATOR)).toEqual({ ...op, status: 'suspended', history: [{ action: 'approve' }, { action: 'suspend' }], updatedAt: iso(NOW), reputation: REP });
    }
  });
  it('an unknown operator is not created', async () => {
    const w = await k3World(); const n = w.rows('kya_operators').length;
    for (const id of ['KOP-PPPPPPPPPPPPPPPP', 'nonsense', null]) expect(await w.registry.recordReputation(id, REP)).toBeNull();
    expect(await w.reputation.recompute('KOP-PPPPPPPPPPPPPPPP')).toBeNull();
    expect(w.rows('kya_operators')).toHaveLength(n);
  });
});

describe('a low score', () => {
  const recommendations = (w) => w.rows('kya_actions').filter(a => a.policyId === KYA_POLICY_IDS.RESTRICT);
  it.each([['shadow', 'would_have'], ['flag', 'flagged'], ['escalate', 'review_queued'], ['block', 'review_queued']])('in mode %s recommends once in 24 h and changes no standing', async (mode, outcome) => {
    const w = await k3World({ mode }); await ruin(w); await observed(w);
    const transitions = ['restrictOperator', '_transition', 'revokeKeyByPlatform', 'revokeKeyByOperator'].map(m => vi.spyOn(w.registry, m));
    const before = await w.stores.operators.get(OPERATOR);
    await w.reputation.tick(); await w.reputation.recompute(OPERATOR);
    w.advance(14 * 3600e3); await w.reputation.recompute(OPERATOR);   // the next UTC day, within 24 h
    expect(recommendations(w)).toMatchObject([{ mode, outcome, subjectKind: 'operator', subjectId: OPERATOR, reasonCodes: ['rep_dispute_lost'], verificationId: null, runId: RUN, simulated: true }]);
    expect(w.reputation.status()).toMatchObject({ recommended: 1, heldBack: 0 });   // its own row is no obstacle worth a number
    w.advance(11 * 3600e3); await w.reputation.recompute(OPERATOR);
    expect(recommendations(w)).toHaveLength(2);
    const after = await w.stores.operators.get(OPERATOR);
    expect(after).toEqual({ ...before, reputation: after.reputation });
    expect(after).toMatchObject({ status: 'active', reputation: { score: expect.any(Number) } });
    for (const t of transitions) expect(t).not.toHaveBeenCalled();
    expect(JSON.stringify(w.audits)).not.toContain('null');
  });
  it('one that a restriction row of the verification holds back is counted, once per row', async () => {
    const w = await k3World(); await ruin(w); await observed(w);
    await w.stores.actions.put({ actionId: 'KAC-AAAAAAAAAAAAAAAA', verificationId: 'KVR-AAAAAAAAAAAAAAAA', subjectKind: 'operator', subjectId: OPERATOR, policyId: KYA_POLICY_IDS.RESTRICT, reasonCodes: ['operator_failures'], ts: iso(NOW - 3600e3), ...TAGS });
    await w.reputation.recompute(OPERATOR); await w.reputation.recompute(OPERATOR);
    expect(recommendations(w)).toHaveLength(1);
    expect(w.reputation.status()).toMatchObject({ recommended: 0, heldBack: 1 });
  });
  it('nothing for an operator that is no longer active', async () => {
    const w = await k3World(); await ruin(w); await observed(w);
    await w.stores.operators.update({ ...(await w.stores.operators.get(OPERATOR)), status: 'restricted' });
    await w.reputation.recompute(OPERATOR);
    expect(recommendations(w)).toEqual([]);
  });
  it('no code of behaviour/ reaches or names a way to change a standing', () => {
    const dir = new URL('../', import.meta.url);
    for (const name of ['reputation-service.js', 'observer.js', 'facts.js', 'counters.js', 'compose.js', 'stores.js']) {
      const source = readFileSync(new URL(name, dir), 'utf8');
      expect(source, name).not.toMatch(/restrictOperator|suspend|revokeKey|_transition|approveOperator|operators\.(put|update|delete)/);
      const targets = findImports(source).map(s => resolveImport(new URL(name, dir).pathname, s)).filter(Boolean);
      expect(targets.filter(t => /registry\.js|analyst|mandates\.js/.test(t)), name).toEqual([]);
    }
  });
});

describe('the tick', () => {
  it('a part that fails does not stop the others, is counted by code and logged once', async () => {
    const w = await k3World(); await observed(w); const query = w.db.query.bind(w.db);
    w.db.query = async (t, ...a) => { if (t === 'pay_disputes') throw Object.assign(new Error('SECRET'), { code: 'ECONNRESET' }); return query(t, ...a); };
    await w.reputation.tick(); await w.reputation.tick();
    expect(w.reputation.status()).toMatchObject({ failed: 2, ticks: 2, lastFailureCode: 'ECONNRESET' });
    expect((await w.stores.operators.get(OPERATOR)).reputation.state).toBe('rated');
    expect(w.logs.filter(l => l.includes('reputation'))).toEqual(['[kya] reputation failed: code=ECONNRESET']);
  });
  it('first after 45 s, then every 5 minutes, never two at once; none after stop()', async () => {
    const w = await k3World(); vi.useFakeTimers();
    try {
      const tick = vi.spyOn(w.reputation, '_tick').mockResolvedValue();
      w.reputation.start(); w.reputation.start();
      await vi.advanceTimersByTimeAsync(44999); expect(tick).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(1); expect(tick).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(300000); expect(tick).toHaveBeenCalledTimes(2);
      await w.reputation.stop(); w.reputation.start();
      await vi.advanceTimersByTimeAsync(900000); expect(tick).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
    {
      const other = await k3World(); const spy = vi.spyOn(other.reputation, '_tick');
      await Promise.all([other.reputation.tick(), other.reputation.tick()]);
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });
});
