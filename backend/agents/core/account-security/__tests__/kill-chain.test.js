// Kill-chain engine (ATO spec §6; plan ATO-2 ruling 5): pure, domain-neutral, idempotent and order-safe.
import { describe, it, expect } from 'vitest';
import { KILL_CHAIN_STAGES, STAGE_RANK, advanceChain, emptyChain, scoreChain, stepFromEvent, validateKillChainConfig } from '../kill-chain.js';
import { KillChainStore } from '../kill-chain-store.js';
import { fakeQueryDb } from '../../safety/__tests__/helpers/fake-query-db.js';

const CFG = validateKillChainConfig({
  version: 'kc-test', windowDays: 7,
  stagePoints: { ACCESS: 20, PERSISTENCE: 15, CASHOUT_SETUP: 20, CASHOUT: 15 },
  compression: { points: 20, fullWithinHours: 1, zeroAfterHours: 24 },
  transitions: [{ from: 'CASHOUT_SETUP', to: 'CASHOUT', withinHours: 72, points: 15, code: 'bank_to_payout_72h' }],
  precursor: { points: 10, code: 'messaging_restriction_7d' },
  highRequiresAccess: true
});
const BANDS = { highFrom: 80 };
const T0 = Date.parse('2026-12-10T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60e3).toISOString();
let n = 0;
const ev = (type, min, extra = {}) => ({ eventId: `E${String(++n).padStart(4, '0')}`, type, ts: at(min), ...extra });
const run = (steps, state = emptyChain({ chainId: 'KC-A1', accountField: 'accountId', accountId: 'A1' })) => {
  for (const [event, band, raw] of steps) state = advanceChain(state, stepFromEvent(event, { band, raw }), CFG, BANDS).state;
  return state;
};

describe('stepFromEvent', () => {
  it('ACCESS needs a grey/high login or an in-session device/IP mismatch; change types map to their stage', () => {
    expect(stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'low', raw: {} }).stages).toEqual([]);
    expect(stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'grey', raw: {} }).stages).toEqual(['ACCESS']);
    expect(stepFromEvent(ev('BANK_CHANGED', 0), { band: 'low', raw: { session_mismatch: 'device' } }).stages).toEqual(['ACCESS', 'CASHOUT_SETUP']);
    expect(stepFromEvent(ev('PAYOUT_REQUESTED', 0), { band: 'low', raw: { session_mismatch: 'none' } }).stages).toEqual(['CASHOUT']);
    expect(stepFromEvent(ev('MFA_RESET', 0), { band: 'low', raw: {} }).stages).toEqual(['PERSISTENCE']);
    expect(stepFromEvent(ev('LOGIN_FAILED', 0), { band: 'high', raw: {} }).stages).toEqual([]);
    expect(stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'low', raw: { external_restriction_7d: 1 } }).precursor).toBe(true);
  });
});

describe('advanceChain', () => {
  it('a fast full chain (risky login -> email -> bank -> payout in 15 min) is high; each step is explained', () => {
    const s = run([[ev('LOGIN_SUCCESS', 0), 'grey', {}], [ev('EMAIL_CHANGED', 4), 'low', {}], [ev('BANK_CHANGED', 9), 'low', {}], [ev('PAYOUT_REQUESTED', 15), 'low', {}]]);
    expect(s.stage).toBe('CASHOUT');
    expect(s.score).toBe(100);   // 70 stage points + 20 compression + 15 transition, capped at 100
    expect(s.reasons).toEqual(['stage_access', 'stage_persistence', 'stage_cashout_setup', 'stage_cashout', 'compressed', 'bank_to_payout_72h']);
  });
  it('stage points alone at the bank change: 20 + 15 + 20 + compression 20 = 75 (grey with live bands)', () => {
    const s = run([[ev('LOGIN_SUCCESS', 0), 'high', {}], [ev('EMAIL_CHANGED', 4), 'low', {}], [ev('BANK_CHANGED', 9), 'low', {}]]);
    expect(s).toMatchObject({ stage: 'CASHOUT_SETUP', score: 75 });
  });
  it('compression fades linearly between 1 h and 24 h and is zero after', () => {
    const slow = run([[ev('LOGIN_SUCCESS', 0), 'grey', {}], [ev('EMAIL_CHANGED', 25 * 60), 'low', {}]]);
    expect(slow.score).toBe(35);
    const mid = run([[ev('LOGIN_SUCCESS', 0), 'grey', {}], [ev('EMAIL_CHANGED', 12.5 * 60), 'low', {}]]);
    expect(mid.score).toBe(45);   // 35 + 20 * (24 - 12.5) / 23
  });
  it('without ACCESS the chain is capped below high (benign chores can be grey, never high)', () => {
    const s = run([[ev('EMAIL_CHANGED', 0), 'low', {}], [ev('BANK_CHANGED', 5), 'low', {}], [ev('PAYOUT_REQUESTED', 10), 'low', { external_restriction_7d: 1 }]]);
    expect(s.score).toBe(79);
    expect(s.reasons).toContain('capped_without_access');
    expect(s.reasons).toContain('messaging_restriction_7d');
  });
  it('the bank -> payout transition counts only within 72 h', () => {
    const inside = run([[ev('BANK_CHANGED', 0), 'low', {}], [ev('PAYOUT_REQUESTED', 71 * 60), 'low', {}]]);
    const outside = run([[ev('BANK_CHANGED', 0), 'low', {}], [ev('PAYOUT_REQUESTED', 73 * 60), 'low', {}]]);
    expect(inside.reasons).toContain('bank_to_payout_72h');
    expect(outside.reasons).not.toContain('bank_to_payout_72h');
    expect(inside.score - outside.score).toBe(15);
  });
  it('hits older than the 7-day window drop out; an emptied window resets the chain (written once)', () => {
    const s1 = run([[ev('BANK_CHANGED', 0), 'low', {}]]);
    const later = stepFromEvent(ev('LOGIN_SUCCESS', 8 * 24 * 60), { band: 'low', raw: {} });
    const r = advanceChain(s1, later, CFG, BANDS);
    expect(r.changed).toBe(true);
    expect(r.state).toMatchObject({ hits: [], stage: 'NONE', score: 0 });
    const again = advanceChain(r.state, stepFromEvent(ev('LOGIN_SUCCESS', 8 * 24 * 60 + 5), { band: 'low', raw: {} }), CFG, BANDS);
    expect(again.changed).toBe(false);   // nothing to track: no write
  });
  it('is idempotent and order-safe: a step at or before the last processed (ts, eventId) is a no-op', () => {
    const e = ev('BANK_CHANGED', 10);
    const s = run([[e, 'low', {}]]);
    expect(advanceChain(s, stepFromEvent(e, { band: 'low', raw: {} }), CFG, BANDS)).toEqual({ state: s, changed: false });
    expect(advanceChain(s, stepFromEvent(ev('EMAIL_CHANGED', 5), { band: 'low', raw: {} }), CFG, BANDS).changed).toBe(false);
  });
  it('keeps at most 200 hits', () => {
    let s = emptyChain({ chainId: 'KC-A1', accountField: 'accountId', accountId: 'A1' });
    for (let i = 0; i < 250; i++) s = advanceChain(s, stepFromEvent(ev('EMAIL_CHANGED', i), { band: 'low', raw: {} }), CFG, BANDS).state;
    expect(s.hits).toHaveLength(200);
  });
  it('scoreChain on no hits is stage NONE, score 0', () => {
    expect(scoreChain([], { atIso: at(0), precursorActive: false }, CFG, BANDS)).toEqual({ stage: 'NONE', score: 0, reasons: [], startedAt: null });
    expect(KILL_CHAIN_STAGES.map(s => STAGE_RANK[s])).toEqual([0, 1, 2, 3]);
  });
});

describe('validateKillChainConfig', () => {
  it('rejects malformed configs with a code', () => {
    for (const bad of [{ ...CFG, version: '' }, { ...CFG, windowDays: 0 }, { ...CFG, stagePoints: { ...CFG.stagePoints, CASHOUT: -1 } },
      { ...CFG, compression: { points: 1, fullWithinHours: 5, zeroAfterHours: 5 } }, { ...CFG, transitions: [{ from: 'X', to: 'CASHOUT', withinHours: 1, points: 1, code: 'x' }] },
      { ...CFG, precursor: { points: 1, code: 'Bad Code' } }, { ...CFG, highRequiresAccess: 'yes' }]) {
      expect(() => validateKillChainConfig(bad)).toThrow(expect.objectContaining({ code: 'kill_chain_config' }));
    }
  });
});

describe('KillChainStore', () => {
  it('stores one row per account and lists active chains with lastEventTs bounded in the WHERE clause', async () => {
    const db = fakeQueryDb();
    const store = new KillChainStore({ getDb: () => db, accountField: 'accountId' });
    expect(store.chainIdFor('A1')).toBe('KC-A1');
    await store.save({ ...emptyChain({ chainId: 'KC-A1', accountField: 'accountId', accountId: 'A1' }), lastEventTs: at(0), runId: 'R1' });
    await store.save({ ...emptyChain({ chainId: 'KC-A2', accountField: 'accountId', accountId: 'A2' }), lastEventTs: at(-10 * 24 * 60), runId: 'R1' });
    expect((await store.get('A1')).chainId).toBe('KC-A1');
    const { chains, truncated } = await store.listActiveSince(at(-60));
    expect(chains.map(c => c.chainId)).toEqual(['KC-A1']);
    expect(truncated).toBe(false);
    expect(db.calls.find(c => c.op === 'query' && c.table === 'kill_chain_states').where).toBe("data->>'lastEventTs' >= ?");
    expect((await store.listByRun('R1')).length).toBe(2);
  });
});
