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
  it('ACCESS needs a grey/high login, a device mismatch, or an ip mismatch on a grey/high event; change types map to their stage', () => {
    expect(stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'low', raw: {} }).stages).toEqual([]);
    expect(stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'grey', raw: {} }).stages).toEqual(['ACCESS']);
    expect(stepFromEvent(ev('BANK_CHANGED', 0), { band: 'low', raw: { session_mismatch: 'device' } }).stages).toEqual(['ACCESS', 'CASHOUT_SETUP']);
    expect(stepFromEvent(ev('PAYOUT_REQUESTED', 0), { band: 'low', raw: { session_mismatch: 'none' } }).stages).toEqual(['CASHOUT']);
    expect(stepFromEvent(ev('MFA_RESET', 0), { band: 'low', raw: {} }).stages).toEqual(['PERSISTENCE']);
    expect(stepFromEvent(ev('LOGIN_FAILED', 0), { band: 'high', raw: {} }).stages).toEqual([]);
    expect(stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'low', raw: { external_restriction_7d: 1 } }).precursor).toBe(true);
    expect(stepFromEvent(ev('PHONE_CHANGED', 0), { band: 'low', raw: { session_mismatch: 'ip' } }).stages).toEqual(['PERSISTENCE']);
    expect(stepFromEvent(ev('PHONE_CHANGED', 0), { band: 'grey', raw: { session_mismatch: 'ip' } }).stages).toEqual(['ACCESS', 'PERSISTENCE']);
    expect(stepFromEvent(ev('PHONE_CHANGED', 0), { band: 'high', raw: { session_mismatch: 'ip' } }).stages).toEqual(['ACCESS', 'PERSISTENCE']);
  });
  it('an ip-only session mismatch grants ACCESS only when the event itself scored grey or worse; a device mismatch always does', () => {
    // (1) ip-only at low: bank change then payout 30 min later -> no ACCESS, pre-access context only, not high
    const ipLow = run([[ev('BANK_CHANGED', 0), 'low', { session_mismatch: 'ip' }], [ev('PAYOUT_REQUESTED', 30), 'low', {}]]);
    expect(ipLow).toMatchObject({ stage: 'NONE', score: 0, reasons: ['pre_access_context'] });
    expect(ipLow.hits.map(h => h.stage)).not.toContain('ACCESS');
    // (2) same with the bank-change event at grey -> ACCESS: 20 + 20 + 15 + compression 20 + transition 15 = 90, high
    const ipGrey = run([[ev('BANK_CHANGED', 0), 'grey', { session_mismatch: 'ip' }], [ev('PAYOUT_REQUESTED', 30), 'low', {}]]);
    expect(ipGrey).toMatchObject({ stage: 'CASHOUT', score: 90, reasons: ['stage_access', 'stage_cashout_setup', 'stage_cashout', 'compressed', 'bank_to_payout_72h'] });
    expect(ipGrey.score).toBeGreaterThanOrEqual(BANDS.highFrom);
    // (3) device mismatch at low still grants ACCESS
    const devLow = run([[ev('BANK_CHANGED', 0), 'low', { session_mismatch: 'device' }], [ev('PAYOUT_REQUESTED', 30), 'low', {}]]);
    expect(devLow).toMatchObject({ stage: 'CASHOUT', score: 90 });
    expect(devLow.hits[0]).toMatchObject({ stage: 'ACCESS', ts: at(0) });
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
  it('without ACCESS, sensitive changes are pre-access context only: no stage points, never high', () => {
    const s = run([[ev('EMAIL_CHANGED', 0), 'low', {}], [ev('BANK_CHANGED', 5), 'low', {}], [ev('PAYOUT_REQUESTED', 10), 'low', { external_restriction_7d: 1 }]]);
    expect(s).toMatchObject({ stage: 'NONE', score: 10, reasons: ['pre_access_context', 'messaging_restriction_7d'] });
    expect(s.hits.map(h => h.stage)).toEqual(['PERSISTENCE', 'CASHOUT_SETUP', 'CASHOUT']);   // recorded as context
  });
  it('the reviewer benign week (email, bank, payout, then a grey login days later) stays low: 20, stage ACCESS', () => {
    const D = 24 * 60;
    const s = run([[ev('EMAIL_CHANGED', 0), 'low', {}], [ev('BANK_CHANGED', D), 'low', {}], [ev('PAYOUT_REQUESTED', 2 * D), 'low', {}], [ev('LOGIN_SUCCESS', 5 * D), 'grey', {}]]);
    expect(s).toMatchObject({ stage: 'ACCESS', score: 20, reasons: ['stage_access', 'pre_access_context'], startedAt: at(5 * D) });
    expect(s.score).toBeLessThan(31);   // low band (greyFrom 31)
  });
  it('the same events with the grey login FIRST reach CASHOUT and high: 70 stage + 15 transition = 85, no compression', () => {
    const D = 24 * 60;
    const s = run([[ev('LOGIN_SUCCESS', 0), 'grey', {}], [ev('EMAIL_CHANGED', D), 'low', {}], [ev('BANK_CHANGED', 2 * D), 'low', {}], [ev('PAYOUT_REQUESTED', 3 * D), 'low', {}]]);
    expect(s).toMatchObject({ stage: 'CASHOUT', score: 85, reasons: ['stage_access', 'stage_persistence', 'stage_cashout_setup', 'stage_cashout', 'bank_to_payout_72h'] });
    expect(s.score).toBeGreaterThanOrEqual(BANDS.highFrom);
  });
  it('the bank -> payout bonus needs the bank change after ACCESS', () => {
    const s = run([[ev('BANK_CHANGED', 0), 'low', {}], [ev('LOGIN_SUCCESS', 10), 'grey', {}], [ev('PAYOUT_REQUESTED', 20), 'low', {}]]);
    expect(s).toMatchObject({ stage: 'CASHOUT', score: 55, reasons: ['stage_access', 'stage_cashout', 'compressed', 'pre_access_context'] });
  });
  it('a sensitive change in a mismatched session is its own ACCESS (same event counts)', () => {
    const s = run([[ev('BANK_CHANGED', 0), 'low', { session_mismatch: 'device' }]]);
    expect(s).toMatchObject({ stage: 'CASHOUT_SETUP', score: 60, reasons: ['stage_access', 'stage_cashout_setup', 'compressed'] });
  });
  it('out-of-order delivery of post-ACCESS events still counts (same result as in order)', () => {
    const login = ev('LOGIN_SUCCESS', 0); const email = ev('EMAIL_CHANGED', 4); const bank = ev('BANK_CHANGED', 9); const pay = ev('PAYOUT_REQUESTED', 15);
    const inOrder = run([[login, 'grey', {}], [email, 'low', {}], [bank, 'low', {}], [pay, 'low', {}]]);
    const shuffled = run([[pay, 'low', {}], [bank, 'low', {}], [login, 'grey', {}], [email, 'low', {}]]);
    expect(shuffled).toMatchObject({ stage: 'CASHOUT', score: 100, reasons: inOrder.reasons, hits: inOrder.hits, startedAt: at(0), lastEventTs: at(15) });
    const late = run([[login, 'grey', {}], [pay, 'low', {}], [bank, 'low', {}]]);
    expect(late.reasons).toEqual(['stage_access', 'stage_cashout_setup', 'stage_cashout', 'compressed', 'bank_to_payout_72h']);
  });
  it('a late event older than the window is ignored', () => {
    const s = run([[ev('LOGIN_SUCCESS', 8 * 24 * 60), 'grey', {}]]);
    expect(advanceChain(s, stepFromEvent(ev('BANK_CHANGED', 0), { band: 'low', raw: {} }), CFG, BANDS)).toEqual({ state: s, changed: false });
  });
  it('same-ts events with different ids both count; a re-delivery of either is a no-op', () => {
    const a = { eventId: 'Z-9', type: 'LOGIN_SUCCESS', ts: at(0) }; const b = { eventId: 'A-1', type: 'EMAIL_CHANGED', ts: at(0) };
    const s = run([[a, 'grey', {}], [b, 'low', {}]]);
    expect(s).toMatchObject({ stage: 'PERSISTENCE', score: 55 });
    expect(advanceChain(s, stepFromEvent(a, { band: 'grey', raw: {} }), CFG, BANDS)).toEqual({ state: s, changed: false });
  });
  it('the cap below high still applies without ACCESS when a precursor alone would reach high', () => {
    const big = validateKillChainConfig({ ...CFG, precursor: { points: 90, code: 'messaging_restriction_7d' } });
    const st = advanceChain(emptyChain({ chainId: 'KC-A1', accountField: 'accountId', accountId: 'A1' }), stepFromEvent(ev('EMAIL_CHANGED', 0), { band: 'low', raw: { external_restriction_7d: 1 } }), big, BANDS).state;
    expect(st).toMatchObject({ score: 79, reasons: ['pre_access_context', 'messaging_restriction_7d', 'capped_without_access'] });
  });
  it('a precursor with no stage hits writes nothing; a precursor expires with the window', () => {
    const empty = emptyChain({ chainId: 'KC-A1', accountField: 'accountId', accountId: 'A1' });
    expect(advanceChain(empty, stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'low', raw: { external_restriction_7d: 2 } }), CFG, BANDS).changed).toBe(false);
    const s = run([[ev('LOGIN_SUCCESS', 0), 'grey', { external_restriction_7d: 1 }]]);
    expect(s).toMatchObject({ score: 30, precursorTs: at(0) });
    const later = run([[ev('LOGIN_SUCCESS', 8 * 24 * 60), 'grey', {}]], s);
    expect(later).toMatchObject({ score: 20, precursorTs: null, reasons: ['stage_access'] });
  });
  it('an event that changes nothing on an active chain is not a write', () => {
    const s = run([[ev('LOGIN_SUCCESS', 0), 'grey', {}], [ev('EMAIL_CHANGED', 4), 'low', {}]]);
    expect(advanceChain(s, stepFromEvent(ev('LOGIN_FAILED', 30), { band: 'high', raw: {} }), CFG, BANDS)).toEqual({ state: s, changed: false });
  });
  it('the bank -> payout transition counts only within 72 h', () => {
    const inside = run([[ev('LOGIN_SUCCESS', -1), 'grey', {}], [ev('BANK_CHANGED', 0), 'low', {}], [ev('PAYOUT_REQUESTED', 71 * 60), 'low', {}]]);
    const outside = run([[ev('LOGIN_SUCCESS', -1), 'grey', {}], [ev('BANK_CHANGED', 0), 'low', {}], [ev('PAYOUT_REQUESTED', 73 * 60), 'low', {}]]);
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
  it('is idempotent: a re-delivered event (same eventId) is a no-op', () => {
    const e = ev('BANK_CHANGED', 10);
    const s = run([[e, 'low', {}]]);
    expect(advanceChain(s, stepFromEvent(e, { band: 'low', raw: {} }), CFG, BANDS)).toEqual({ state: s, changed: false });
  });
  it('keeps at most 200 hits, never dropping the first ACCESS or the first hit per stage', () => {
    let s = run([[ev('LOGIN_SUCCESS', 0), 'grey', {}], [ev('BANK_CHANGED', 1), 'low', {}]]);
    for (let i = 0; i < 250; i++) s = advanceChain(s, stepFromEvent(ev('EMAIL_CHANGED', 2 + i), { band: 'low', raw: {} }), CFG, BANDS).state;
    expect(s.hits).toHaveLength(200);
    expect(s.hits[0]).toMatchObject({ stage: 'ACCESS', ts: at(0) });
    expect(s.hits.filter(h => h.stage === 'CASHOUT_SETUP')).toHaveLength(1);
    expect(s.hits.find(h => h.stage === 'PERSISTENCE').ts).toBe(at(2));
    expect(s.hits.at(-1).ts).toBe(at(251));
    expect(s).toMatchObject({ stage: 'CASHOUT_SETUP', startedAt: at(0) });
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
      { ...CFG, precursor: { points: 1, code: 'Bad Code' } }, { ...CFG, highRequiresAccess: 'yes' },
      { ...CFG, transitions: [{ from: 'CASHOUT', to: 'CASHOUT', withinHours: 1, points: 1, code: 'x' }] },
      { ...CFG, transitions: [{ from: 'CASHOUT', to: 'ACCESS', withinHours: 1, points: 1, code: 'x' }] }]) {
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
  it('listActiveSince reports truncation past the limit', async () => {
    const db = fakeQueryDb();
    const store = new KillChainStore({ getDb: () => db, accountField: 'accountId' });
    for (const id of ['A1', 'A2', 'A3']) await store.save({ ...emptyChain({ chainId: `KC-${id}`, accountField: 'accountId', accountId: id }), lastEventTs: at(0) });
    const r = await store.listActiveSince(at(-60), 2);
    expect(r.chains).toHaveLength(2);
    expect(r.truncated).toBe(true);
    expect(db.calls.find(c => c.op === 'query').limit).toBe(3);
  });
});
