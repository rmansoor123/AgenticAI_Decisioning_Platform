// Plan P2 rulings 3-8, 11 (R2). Mode semantics x actions, forced shadow, "executed" writes payments tables only, idempotency
// per (checkout, policy), liability settle, money, holds, audit. Adversarial cases for money and mode paths.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PaymentsExecutor } from '../executor.js';
import { ACTIONS_V1 } from './helpers/actions-v1.js';
import { PAYMENTS_POLICIES, PAYMENTS_POLICY_IDS as P, POLICY_BY_ACTION } from '../policies/payments-pack.js';
import { KEYED_HASH_RE } from '../../../agents/core/payment-risk/hashing.js';

const registry = (mode = 'shadow', over = {}) => ({ get: (id) => { const p = PAYMENTS_POLICIES.find(x => x.policyId === id); return p ? { ...p, mode: over[id] ?? mode, version: 2 } : null; } });
const controlsOff = { isKillSwitchOn: () => false };
const DEV = 'dvk_' + 'd'.repeat(32);
const CARD = 'cfp_' + 'c'.repeat(32);
const checkout = (over = {}) => ({ checkoutId: 'CHK-EXEC-000001', eventId: 'PCE-EXEC-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-EXEC', simulated: true, buyerId: 'BYR-SECRETBUYER', merchantId: 'SLR-MERCH', cardFingerprint: CARD, deviceKey: DEV, ipKey: 'ipk_' + 'e'.repeat(32), bin: '990001', last4: '4242', amount: 49.99, issuer: null, ...over });
const score = (band = 'grey', value = 45) => ({ value, band, weightsVersion: 'pay-weights-v0', factors: [] });
function recordingDb() {
  const db = fakeQueryDb();
  const writes = [];
  const wrap = (op) => async (table, ...rest) => { writes.push({ op, table }); return db[op](table, ...rest); };
  return { db: { ...db, insert: wrap('insert'), update: wrap('update'), delete: wrap('delete') }, writes, raw: db };
}
const make = ({ mode = 'shadow', over = {}, controls = controlsOff, reg, audit = null, db = fakeQueryDb(), clock } = {}) =>
  new PaymentsExecutor({ getDb: () => db, getRegistry: () => (reg === undefined ? registry(mode, over) : reg), getControls: () => controls, getAudit: () => audit, config: ACTIONS_V1, log: () => {}, ...(clock ? { clock } : {}) });
const decide = (ex, { c = checkout(), band = 'grey', raw = null, basis } = {}) => ex.decide({ checkout: c, score: score(band), band, raw, ...(basis ? { basis } : {}) });

describe('mode semantics (ruling 3) for every action', () => {
  const cases = [['grey', 'require_3ds', 'challenge_required'], ['high', 'manual_review', 'review_required'], ['critical', 'decline', 'declined']];
  it.each(cases)('band %s -> %s: shadow would_have, flag flagged, escalate review_queued, block executed, draft/retired nothing', async (band, action, state) => {
    const expectOutcome = { shadow: ['would_have', null], flag: ['flagged', null], escalate: ['review_queued', 'review_required'], block: ['executed', state] };
    for (const [mode, [outcome, preventionState]] of Object.entries(expectOutcome)) {
      const [r] = await decide(make({ mode }), { band });
      expect(r).toMatchObject({ policyId: POLICY_BY_ACTION[action], action, mode, outcome, wouldHave: outcome === 'would_have', preventionState, policyVersion: 2 });
    }
    for (const mode of ['draft', 'retired']) {
      const ex = make({ mode });
      expect(await decide(ex, { band })).toEqual([]);
      expect(ex.status().policyOff).toBe(1);
    }
  });
  it('velocity hold: shadow places a would_have hold; block places an executed hold; flag / escalate place none', async () => {
    for (const [mode, holdOutcome] of [['shadow', 'would_have'], ['block', 'executed'], ['flag', null], ['escalate', null]]) {
      const db = fakeQueryDb();
      const [r] = await decide(make({ mode, db }), { band: 'low', raw: { device_cards_h24: 7 } });
      expect(r.action).toBe('velocity_hold');
      const holds = [...(db.tables.get('pay_holds')?.values() || [])].map(x => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data));
      expect(holds.map(h => h.outcome)).toEqual(holdOutcome ? [holdOutcome] : []);
      if (holdOutcome) expect(r.holds).toEqual([{ holdId: holds[0].holdId, kind: 'device', expiresAt: '2026-12-11T12:00:00.000Z', existing: false }]);
    }
  });
});

describe('forced shadow (R2: fail-closed to shadow)', () => {
  const reasons = async (opts) => (await decide(make({ mode: 'block', ...opts }), { band: 'critical' }))[0];
  it.each([
    ['no registry', { reg: null }, 'registry_unavailable'],
    ['policy missing', { reg: { get: () => null } }, 'policy_not_registered'],
    ['registry.get throws', { reg: { get: () => { throw new Error('boom'); } } }, 'registry_unreadable'],
    ['kill switch on', { controls: { isKillSwitchOn: () => true } }, 'kill_switch'],
    ['controls null with a registry', { controls: null }, 'kill_switch'],
    ['isKillSwitchOn missing', { controls: {} }, 'kill_switch'],
    ['isKillSwitchOn throws', { controls: { isKillSwitchOn: () => { throw new Error('x'); } } }, 'kill_switch'],
    ['isKillSwitchOn returns a non-boolean', { controls: { isKillSwitchOn: () => 'no' } }, 'kill_switch']
  ])('%s -> shadow would_have with reason %s, never executed', async (_n, opts, reason) => {
    const r = await reasons(opts);
    expect(r).toMatchObject({ mode: 'shadow', outcome: 'would_have', preventionState: null });
    expect(r.reasonCodes).toContain(reason);
  });
  it('a throwing controls getter and a throwing registry getter force shadow too', async () => {
    const ex = new PaymentsExecutor({ getDb: () => fakeQueryDb(), getRegistry: () => registry('block'), getControls: () => { throw new Error('x'); }, config: ACTIONS_V1, log: () => {} });
    expect((await decide(ex, { band: 'critical' }))[0]).toMatchObject({ outcome: 'would_have', reasonCodes: expect.arrayContaining(['kill_switch']) });
    const ex2 = new PaymentsExecutor({ getDb: () => fakeQueryDb(), getRegistry: () => { throw new Error('x'); }, getControls: () => controlsOff, config: ACTIONS_V1, log: () => {} });
    expect((await decide(ex2, { band: 'critical' }))[0]).toMatchObject({ outcome: 'would_have', reasonCodes: expect.arrayContaining(['registry_unreadable']) });
  });
  it('an unknown mode records would_have with unknown_mode', async () => {
    const [r] = await decide(make({ mode: 'enforce' }), { band: 'critical' });
    expect(r).toMatchObject({ outcome: 'would_have', reasonCodes: expect.arrayContaining(['unknown_mode']) });
  });
});

describe('"executed" changes payments tables only (ruling 4)', () => {
  it('every action at block (incl. holds and a held later checkout) writes only pay_actions and pay_holds; no produce/publish', async () => {
    const { db, writes } = recordingDb();
    const audit = { record: vi.fn(async () => {}) };
    const ex = make({ mode: 'block', db, audit });
    await decide(ex, { band: 'critical', raw: { device_cards_h24: 12, bin_small_m15: 11, declines_card_h24: 3 }, c: checkout({ amount: 3 }) });
    await decide(ex, { band: 'high', c: checkout({ checkoutId: 'CHK-EXEC-000002', ts: '2026-12-10T12:10:00.000Z' }) });
    await decide(ex, { band: 'grey', c: checkout({ checkoutId: 'CHK-EXEC-000003', ts: '2026-12-10T12:20:00.000Z', amount: 2 }) });
    await ex.settleLiability(checkout({ issuer: { eventId: 'PIE-EXEC-000001', decision: 'approved', threeDS: 'frictionless', liabilityShift: true } }));
    expect(writes.length).toBeGreaterThan(4);
    expect([...new Set(writes.map(w => w.table))].sort()).toEqual(['pay_actions', 'pay_holds']);
    expect(writes.some(w => w.op === 'delete')).toBe(false);
    expect(audit.record.mock.calls.map(([e]) => e.type).every(t => t.startsWith('payments.'))).toBe(true);
  });
  it('rows carry the checkout id and codes only: no buyer, merchant, card, device, IP, BIN or last-4 value', async () => {
    const db = fakeQueryDb();
    const ex = make({ mode: 'shadow', db });
    await decide(ex, { band: 'critical', raw: { device_cards_h24: 12, bin_small_m15: 11, declines_card_h24: 4 }, c: checkout({ amount: 3 }) });
    const rows = [...db.tables.get('pay_actions').values()].map(x => JSON.stringify(x.data ?? x));
    expect(rows.length).toBe(2);
    for (const r of rows) for (const v of ['BYR-SECRETBUYER', 'SLR-MERCH', CARD, DEV, 'ipk_', '990001', '4242', 'buyerId', 'merchantId']) expect(r).not.toContain(v);
    const holds = [...db.tables.get('pay_holds').values()].map(x => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data));
    expect(holds.map(h => h.kind).sort()).toEqual(['bin', 'card', 'device']);
    for (const h of holds) expect(h.kind === 'bin' ? /^99\d{4}$/.test(h.targetRef) : KEYED_HASH_RE.test(h.targetRef)).toBe(true);
  });
});

describe('idempotency per (checkout, policy) (ruling 6)', () => {
  it('re-delivery writes nothing new; pass 2 (agent raise) adds only the newly matching policy', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    expect((await decide(ex, { band: 'grey' })).map(r => r.policyId)).toEqual([P.THREE_DS]);
    expect(await decide(ex, { band: 'grey' })).toEqual([]);
    expect(ex.status().deduped).toBe(1);
    const pass2 = await decide(ex, { band: 'high', basis: 'agent_raise' });
    expect(pass2.map(r => [r.policyId, r.basis, r.band, r.deterministicBand])).toEqual([[P.REVIEW, 'agent_raise', 'high', 'high']]);
    expect(await decide(ex, { band: 'high', basis: 'agent_raise' })).toEqual([]);
    expect(db.tables.get('pay_actions').size).toBe(2);
  });
});

describe('liability and money (ruling 5; adversarial)', () => {
  it('pending until the issuer merges; settle is idempotent; a conflicting issuer never changes a settled row', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    const [r] = await decide(ex, { band: 'grey' });
    expect(r.liability).toMatchObject({ carrier: 'pending', basis: 'issuer_pending', settledAt: null });
    const issuer = { eventId: 'PIE-EXEC-000001', decision: 'approved', threeDS: 'not_attempted', liabilityShift: false };
    expect(await ex.settleLiability(checkout({ issuer }))).toBe(1);
    expect(await ex.settleLiability(checkout({ issuer }))).toBe(0);
    expect(await ex.settleLiability(checkout({ issuer: { ...issuer, eventId: 'PIE-OTHER-000001', liabilityShift: true, threeDS: 'frictionless' } }))).toBe(0);
    expect(ex.status().liabilityConflicts).toBe(1);
    const row = await ex.actions.get(r.actionId);
    expect(row.liability).toMatchObject({ carrier: 'merchant', basis: 'no_shift', issuerEventId: 'PIE-EXEC-000001' });
  });
  it('an issuer already merged (stub first) is priced at decision time', async () => {
    const [r] = await decide(make(), { band: 'grey', c: checkout({ issuer: { eventId: 'PIE-X-000001', decision: 'approved', threeDS: 'challenge_passed', liabilityShift: true } }) });
    expect(r.liability).toMatchObject({ carrier: 'issuer', basis: 'three_ds_shift' });
  });
  it.each([[12.35, 12.35], [0.1 + 0.2, 0.3], [NaN, null], [-5, null], [0, null], [50000.01, null], ['49.99', null]])('amount %p -> amountAtRisk %p (never negative)', async (amount, expected) => {
    const [r] = await decide(make(), { band: 'grey', c: checkout({ amount }) });
    expect(r.amountAtRisk).toBe(expected);
    expect(r.reasonCodes.includes('amount_invalid')).toBe(expected === null);
  });
});

describe('velocity holds (ruling 8)', () => {
  it('a later checkout on a held device within the ttl is matched (held_target_device); after expiry it is not', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    await decide(ex, { band: 'low', raw: { device_cards_h24: 6 } });
    const [m] = await decide(ex, { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-000002', ts: '2026-12-11T11:59:00.000Z' }) });
    expect(m).toMatchObject({ policyId: P.VELOCITY_HOLD, reasonCodes: ['held_target_device'], heldBy: [{ kind: 'device' }] });
    expect(await decide(ex, { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-000003', ts: '2026-12-11T12:00:00.000Z' }) })).toEqual([]);
    expect(ex.status()).toMatchObject({ holdsPlaced: 1, heldMatches: 1 });
  });
  it('a BIN hold covers small amounts only; a second trigger while active places no second hold', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    await decide(ex, { band: 'low', raw: { bin_small_m15: 10 }, c: checkout({ amount: 1, deviceKey: null, cardFingerprint: null }) });
    expect(await decide(ex, { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-000004', ts: '2026-12-10T12:05:00.000Z', amount: 50, deviceKey: 'dvk_' + 'z'.repeat(32), cardFingerprint: 'cfp_' + 'y'.repeat(32) }) })).toEqual([]);
    const [m] = await decide(ex, { band: 'low', raw: { bin_small_m15: 12 }, c: checkout({ checkoutId: 'CHK-EXEC-000005', ts: '2026-12-10T12:06:00.000Z', amount: 2, deviceKey: 'dvk_' + 'x'.repeat(32), cardFingerprint: 'cfp_' + 'w'.repeat(32) }) });
    expect(m.reasonCodes).toEqual(['trigger_bin_small_m15', 'held_target_bin']);
    expect(m.holds).toEqual([expect.objectContaining({ kind: 'bin', existing: true })]);
    expect(ex.status().holdsExisting).toBe(1);
  });
  it('hold classes never mix: a shadow hold does not hold a block-mode checkout', async () => {
    const db = fakeQueryDb();
    await decide(make({ db }), { band: 'low', raw: { device_cards_h24: 6 } });
    expect(await decide(make({ db, mode: 'block' }), { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-000006', ts: '2026-12-10T12:30:00.000Z' }) })).toEqual([]);
  });
  it('a missing target key records hold_target_missing_<kind> and places nothing', async () => {
    const [r] = await decide(make(), { band: 'low', raw: { device_cards_h24: 6 }, c: checkout({ deviceKey: null }) });
    expect(r.reasonCodes).toContain('hold_target_missing_device');
    expect(r.holds).toEqual([]);
  });
});

describe('audit (ruling 11) and failure isolation', () => {
  it('shadow rows roll up (counts only, at 200 or 5 min); flagged / review_queued / executed are individual entries', async () => {
    const audit = { record: vi.fn(async () => {}) };
    const ex = make({ audit });
    for (let i = 0; i < 200; i++) await decide(ex, { band: 'grey', c: checkout({ checkoutId: `CHK-EXEC-${String(i).padStart(6, '0')}` }) });
    expect(audit.record).toHaveBeenCalledTimes(1);
    const [e] = audit.record.mock.calls[0];
    expect(e).toMatchObject({ type: 'payments.would_have_rollup', summary: { total: 200, threeDs: 200, decline: 0, velocityHold: 0, review: 0 }, refs: [] });
    const ex2 = make({ audit: { record: vi.fn() }, over: { [P.DECLINE]: 'block', [P.REVIEW]: 'flag', [P.THREE_DS]: 'escalate' } });
    await decide(ex2, { band: 'critical' }); await decide(ex2, { band: 'high', c: checkout({ checkoutId: 'CHK-EXEC-777777' }) }); await decide(ex2, { band: 'grey', c: checkout({ checkoutId: 'CHK-EXEC-888888' }) });
    expect(ex2.getAudit().record.mock.calls.map(([x]) => x.type)).toEqual(['payments.action_executed', 'payments.action_flagged', 'payments.review_queued']);
    for (const [x] of ex2.getAudit().record.mock.calls) expect(JSON.stringify(x)).not.toMatch(/BYR-|SLR-|dvk_|cfp_|ipk_|990001/);
  });
  it('a throwing audit never changes the outcome; a failing store returns [] and counts failed (never throws)', async () => {
    const ex = make({ mode: 'block', audit: { record: () => { throw new Error('audit down'); } } });
    expect((await decide(ex, { band: 'critical' }))[0].outcome).toBe('executed');
    expect(ex.status().auditFailed).toBe(1);
    const bad = make({ db: { ...fakeQueryDb(), getById: async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); } } });
    await expect(decide(bad, { band: 'grey' })).resolves.toEqual([]);
    expect(bad.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNRESET' });
  });
});

describe('A7: holds are matched only in shadow and block', () => {
  it('a shadow hold exists and the velocity policy is at flag (or escalate) -> no held match, []', async () => {
    const db = fakeQueryDb();
    await decide(make({ db }), { band: 'low', raw: { device_cards_h24: 6 } });
    expect(db.tables.get('pay_holds').size).toBe(1);
    for (const mode of ['flag', 'escalate']) {
      const ex = make({ db, over: { [P.VELOCITY_HOLD]: mode } });
      expect(await decide(ex, { band: 'low', c: checkout({ checkoutId: `CHK-EXEC-A7${mode.toUpperCase()}`, ts: '2026-12-10T12:30:00.000Z' }) })).toEqual([]);
      expect(ex.status().heldMatches).toBe(0);
    }
    // control: the same later checkout in shadow is held
    const [m] = await decide(make({ db }), { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-A7SHADOW', ts: '2026-12-10T12:30:00.000Z' }) });
    expect(m.reasonCodes).toEqual(['held_target_device']);
  });
});

describe('forced shadow under block (adversarial money/mode)', () => {
  it.each([
    ['kill switch on', { controls: { isKillSwitchOn: () => true } }],
    ['controls null', { controls: null }],
    ['controls unreadable', { controls: { isKillSwitchOn: () => { throw new Error('x'); } } }],
    ['mode unreadable', { reg: { get: () => { throw new Error('x'); } } }],
    ['mode null', { reg: { get: (id) => ({ ...PAYMENTS_POLICIES.find(x => x.policyId === id), mode: null, version: 2 }) } }]
  ])('%s: every action records would_have, holds are would_have, no executed state anywhere', async (_n, opts) => {
    const { db, writes, raw } = recordingDb();
    const audit = { record: vi.fn(async () => {}) };
    const ex = make({ mode: 'block', db, audit, ...opts });
    const recs = await decide(ex, { band: 'critical', raw: { device_cards_h24: 12, bin_small_m15: 11, declines_card_h24: 3 }, c: checkout({ amount: 3 }) });
    expect(recs.map(r => r.action).sort()).toEqual(['decline', 'velocity_hold']);
    for (const r of recs) expect(r).toMatchObject({ mode: 'shadow', outcome: 'would_have', wouldHave: true, preventionState: null });
    const holds = [...raw.tables.get('pay_holds').values()].map(x => x.data);
    expect(holds.length).toBe(3);
    expect(holds.every(h => h.outcome === 'would_have')).toBe(true);
    expect([...new Set(writes.map(w => w.table))].sort()).toEqual(['pay_actions', 'pay_holds']);
    expect(ex.status().executed).toBe(0);
    expect(audit.record).not.toHaveBeenCalled();
  });
  it('modeOf and killSwitchOn report the forced reading', () => {
    expect(make({ mode: 'block', controls: null }).killSwitchOn()).toBe(true);
    expect(make({ mode: 'block' }).killSwitchOn()).toBe(false);
    expect(make({ mode: 'block', controls: null }).modeOf(P.DECLINE)).toEqual({ mode: 'shadow', version: 2, fallback: 'kill_switch' });
    expect(make({ mode: 'block' }).modeOf(P.DECLINE)).toEqual({ mode: 'block', version: 2, fallback: null });
  });
});

describe('idempotency under concurrency (ruling 6)', () => {
  it('concurrent decide calls for one checkout write one row per policy and return each record once', async () => {
    const db = fakeQueryDb({ slow: true });
    const ex = make({ db, mode: 'block' });
    const results = await Promise.all(Array.from({ length: 5 }, () => decide(ex, { band: 'critical', raw: { device_cards_h24: 9 } })));
    expect(results.flat().map(r => r.policyId).sort()).toEqual([P.DECLINE, P.VELOCITY_HOLD].sort());
    expect(db.tables.get('pay_actions').size).toBe(2);
    expect(db.tables.get('pay_holds').size).toBe(1);
    expect(ex.status()).toMatchObject({ executed: 2, deduped: 8, holdsPlaced: 1 });
  });
  it('concurrent triggers on one device from different checkouts place one hold (the rest reference it)', async () => {
    const db = fakeQueryDb({ slow: true });
    const ex = make({ db });
    const recs = (await Promise.all([1, 2, 3].map(i => decide(ex, { band: 'low', raw: { device_cards_h24: 7 }, c: checkout({ checkoutId: `CHK-EXEC-CC000${i}`, ts: `2026-12-10T12:0${i}:00.000Z` }) })))).flat();
    expect(recs).toHaveLength(3);
    expect(db.tables.get('pay_holds').size).toBe(1);
    expect(recs.map(r => r.holds[0].existing).sort()).toEqual([false, true, true]);
    expect(new Set(recs.map(r => r.holds[0].holdId)).size).toBe(1);
  });
  it('a settle issued while a decide is in flight still settles the new row', async () => {
    const db = fakeQueryDb({ slow: true });
    const ex = make({ db });
    const issuer = { eventId: 'PIE-EXEC-000009', decision: 'declined', threeDS: null, liabilityShift: false };
    const [recs, n] = await Promise.all([decide(ex, { band: 'grey' }), ex.settleLiability(checkout({ issuer }))]);
    expect(recs).toHaveLength(1);
    expect(n).toBe(1);
    expect((await ex.actions.get(recs[0].actionId)).liability).toMatchObject({ carrier: 'none', basis: 'not_authorized', issuerEventId: 'PIE-EXEC-000009' });
  });
});

describe('fail-safe handling of the Task 3 null / false returns', () => {
  it('an issuer with an unknown decision prices pending (no event id) and never settles a row', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    const odd = { eventId: 'PIE-ODD-000001', decision: 'maybe', threeDS: 'frictionless', liabilityShift: true };
    const [r] = await decide(ex, { band: 'grey', c: checkout({ issuer: odd }) });
    expect(r.liability).toEqual({ carrier: 'pending', basis: 'issuer_pending', threeDS: null, issuerEventId: null, settledAt: null });
    expect(await ex.settleLiability(checkout({ issuer: odd }))).toBe(0);
    expect((await ex.actions.get(r.actionId)).liability.carrier).toBe('pending');
    expect(await ex.settleLiability(checkout({ issuer: { ...odd, decision: 'approved' } }))).toBe(1);
  });
  it('a sub-cent amount is not priced (amount_invalid) and does not satisfy a small-amount hold', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    const [r] = await decide(ex, { band: 'grey', c: checkout({ amount: 0.004 }) });
    expect(r).toMatchObject({ amountAtRisk: null, reasonCodes: expect.arrayContaining(['amount_invalid']) });
    await decide(ex, { band: 'low', raw: { bin_small_m15: 10 }, c: checkout({ checkoutId: 'CHK-EXEC-SUBC01', amount: 1, deviceKey: null, cardFingerprint: null }) });
    expect(await decide(ex, { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-SUBC02', ts: '2026-12-10T12:01:00.000Z', amount: 0.004, deviceKey: null, cardFingerprint: null }) })).toEqual([]);
  });
  it.each([['2026-12-10 12:00:00'], ['not a time'], [null], ['2026-02-31T12:00:00.000Z']])('checkout ts %p: the velocity action records hold_invalid_<kind> and places no hold', async (ts) => {
    const db = fakeQueryDb();
    const [r] = await decide(make({ db, mode: 'block' }), { band: 'low', raw: { device_cards_h24: 7, declines_card_h24: 3 }, c: checkout({ ts }) });
    expect(r).toMatchObject({ action: 'velocity_hold', outcome: 'executed', holds: [] });
    expect(r.reasonCodes).toEqual(expect.arrayContaining(['hold_invalid_device', 'hold_invalid_card']));
    expect(db.tables.get('pay_holds')?.size ?? 0).toBe(0);
  });
  it('a checkout without a usable id is refused (no row), counted as failed and never throws', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    for (const c of [checkout({ checkoutId: null }), checkout({ checkoutId: '' }), null, undefined]) await expect(ex.decide({ checkout: c, score: score(), band: 'grey' })).resolves.toEqual([]);
    await expect(ex.decide()).resolves.toEqual([]);
    expect(db.tables.get('pay_actions')?.size ?? 0).toBe(0);
    expect(ex.status()).toMatchObject({ failed: 5, lastFailureCode: 'checkout_invalid' });
    await expect(ex.settleLiability(null)).resolves.toBe(0);
  });
});

describe('no identity values in logs or audit', () => {
  it('a failure logs the checkout id and an error code only, never the error message or identity values', async () => {
    const lines = [];
    const err = Object.assign(new Error('row for BYR-SECRETBUYER card ' + CARD + ' 990001'), { code: 'XX001' });
    const db = { ...fakeQueryDb(), getById: async () => { throw err; }, query: async () => { throw err; } };
    const ex = new PaymentsExecutor({ getDb: () => db, getRegistry: () => registry('block'), getControls: () => controlsOff, getAudit: () => null, config: ACTIONS_V1, log: (m) => lines.push(m) });
    await decide(ex, { band: 'critical', raw: { device_cards_h24: 9 } });
    await ex.settleLiability(checkout({ issuer: { eventId: 'PIE-X-000002', decision: 'approved', threeDS: null, liabilityShift: false } }));
    expect(lines.length).toBe(2);
    for (const l of lines) {
      expect(l).toContain('XX001');
      expect(l).not.toMatch(/BYR-|SLR-|dvk_|cfp_|ipk_|990001|4242/);
    }
  });
  it('a velocity hold at block audits codes only (no target values)', async () => {
    const audit = { record: vi.fn(async () => {}) };
    const ex = make({ mode: 'block', audit });
    await decide(ex, { band: 'critical', raw: { device_cards_h24: 12, bin_small_m15: 11, declines_card_h24: 3 }, c: checkout({ amount: 3 }) });
    expect(audit.record).toHaveBeenCalledTimes(2);
    for (const [x] of audit.record.mock.calls) expect(JSON.stringify(x)).not.toMatch(/BYR-|SLR-|dvk_|cfp_|ipk_|990001|4242/);
  });
});

describe('fix round 1', () => {
  const holdsOf = (db) => [...(db.tables.get('pay_holds')?.values() || [])].map(x => x.data);
  it('I1: modes are resolved once per decision (a promotion between reads never executes on shadow-only evidence)', async () => {
    const db = fakeQueryDb();
    await decide(make({ db }), { band: 'low', raw: { device_cards_h24: 6 } });   // a shadow would_have hold
    let reads = 0;
    const flip = { get: (id) => { const p = PAYMENTS_POLICIES.find(x => x.policyId === id); if (id === P.VELOCITY_HOLD) reads++; return { ...p, mode: id === P.VELOCITY_HOLD && reads === 1 ? 'shadow' : 'block', version: 2 }; } };
    const [r] = await decide(make({ db, reg: flip }), { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-I1A', ts: '2026-12-10T12:30:00.000Z' }) });
    expect(r).toMatchObject({ mode: 'shadow', outcome: 'would_have', preventionState: null, reasonCodes: ['held_target_device'] });
    expect(reads).toBe(1);
  });
  it('I1: the kill switch is read once per decision (released between reads -> still shadow for that decision)', async () => {
    const db = fakeQueryDb();
    await decide(make({ db }), { band: 'low', raw: { device_cards_h24: 6 } });
    let ks = 0;
    const controls = { isKillSwitchOn: () => ks++ === 0 };
    const [k] = await decide(make({ db, mode: 'block', controls }), { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-I1B', ts: '2026-12-10T12:31:00.000Z' }) });
    expect(k).toMatchObject({ mode: 'shadow', outcome: 'would_have', preventionState: null, reasonCodes: ['held_target_device', 'kill_switch'] });
    expect(ks).toBe(1);
  });
  it('M2: a hung db call times out (decide_timeout), the queue moves on, and the abandoned run writes nothing late', async () => {
    const base = fakeQueryDb();
    let n = 0;
    const db = { ...base, query: (...a) => (n++ === 0 ? new Promise(r => setTimeout(() => r([]), 120)) : base.query(...a)) };
    const ex = new PaymentsExecutor({ getDb: () => db, getRegistry: () => registry('block'), getControls: () => controlsOff, config: ACTIONS_V1, log: () => {}, timeoutMs: 30 });
    const p1 = decide(ex, { band: 'critical', raw: { device_cards_h24: 9 } });
    const p2 = decide(ex, { band: 'grey', c: checkout({ checkoutId: 'CHK-EXEC-M2B' }) });
    expect(ex.status().queueDepth).toBe(2);
    expect(await p1).toEqual([]);
    expect((await p2).map(r => r.policyId)).toEqual([P.THREE_DS]);
    expect(ex.status()).toMatchObject({ failed: 1, lastFailureCode: 'decide_timeout', queueDepth: 0 });
    await new Promise(r => setTimeout(r, 160));   // the hung query resolves: the abandoned decision must not write
    expect([...base.tables.get('pay_actions').values()].map(x => x.data.checkoutId)).toEqual(['CHK-EXEC-M2B']);
    expect(base.tables.get('pay_holds')?.size ?? 0).toBe(0);
  });
  it('M2: a never-resolving db times out every queued item and never wedges; settle is bounded too', async () => {
    const never = () => new Promise(() => {});
    const db = { ...fakeQueryDb(), query: never, getById: never, insert: never, update: never };
    const ex = new PaymentsExecutor({ getDb: () => db, getRegistry: () => registry('shadow'), getControls: () => controlsOff, config: ACTIONS_V1, log: () => {}, timeoutMs: 20 });
    const all = await Promise.all([decide(ex, { band: 'grey' }), ex.settleLiability(checkout({ issuer: { eventId: 'PIE-M2-000001', decision: 'approved', threeDS: null, liabilityShift: false } })), decide(ex, { band: 'grey' })]);
    expect(all).toEqual([[], 0, []]);
    expect(ex.status()).toMatchObject({ failed: 3, lastFailureCode: 'decide_timeout', queueDepth: 0 });
  });
  it('M3: a failing hold write leaves the executed row and its audit entry, marked hold_write_failed_<kind>, and no hold', async () => {
    const base = fakeQueryDb();
    const db = { ...base, insert: async (t, ...rest) => { if (t === 'pay_holds') throw Object.assign(new Error('x'), { code: 'EHOLD' }); return base.insert(t, ...rest); } };
    const audit = { record: vi.fn(async () => {}) };
    const [r] = await decide(make({ db, mode: 'block', audit }), { band: 'low', raw: { device_cards_h24: 9 } });
    expect(r).toMatchObject({ outcome: 'executed', preventionState: 'held', holds: [], reasonCodes: expect.arrayContaining(['hold_write_failed_device']) });
    expect((await new PaymentsExecutor({ getDb: () => base, config: ACTIONS_V1, log: () => {} }).actions.get(r.actionId)).reasonCodes).toContain('hold_write_failed_device');
    expect(audit.record.mock.calls.map(([e]) => e.type)).toEqual(['payments.action_executed']);
    expect(base.tables.get('pay_holds')?.size ?? 0).toBe(0);
  });
  it('M3: a failing action-row write places no hold and emits no audit entry', async () => {
    const base = fakeQueryDb();
    const db = { ...base, insert: async (t, ...rest) => { if (t === 'pay_actions') throw Object.assign(new Error('x'), { code: 'EROW' }); return base.insert(t, ...rest); } };
    const audit = { record: vi.fn(async () => {}) };
    const ex = make({ db, mode: 'block', audit });
    expect(await decide(ex, { band: 'low', raw: { device_cards_h24: 9, declines_card_h24: 3 } })).toEqual([]);
    expect(base.tables.get('pay_holds')?.size ?? 0).toBe(0);
    expect(audit.record).not.toHaveBeenCalled();
    expect(ex.status()).toMatchObject({ failed: 1, lastFailureCode: 'EROW', executed: 0 });
  });
  it('M3: every executed hold has its action row (hold rows reference stored actions)', async () => {
    const db = fakeQueryDb();
    const ex = make({ db, mode: 'block' });
    await decide(ex, { band: 'critical', raw: { device_cards_h24: 12, bin_small_m15: 11, declines_card_h24: 3 }, c: checkout({ amount: 3 }) });
    const holds = holdsOf(db);
    expect(holds.length).toBe(3);
    for (const h of holds) expect((await ex.actions.get(h.actionId))?.holds.map(x => x.holdId)).toContain(h.holdId);
  });
  it('M4: a simulated checkout matches only holds of its own run', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    await decide(ex, { band: 'low', raw: { bin_small_m15: 10 }, c: checkout({ amount: 1, runId: 'PSIM-RUNA', deviceKey: null, cardFingerprint: null }) });
    const other = (over) => checkout({ ts: '2026-12-10T12:05:00.000Z', amount: 2, runId: 'PSIM-RUNB', deviceKey: null, cardFingerprint: null, ...over });
    expect(await decide(ex, { band: 'low', c: other({ checkoutId: 'CHK-EXEC-M4B1' }) })).toEqual([]);
    const [own] = await decide(ex, { band: 'low', raw: { bin_small_m15: 11 }, c: other({ checkoutId: 'CHK-EXEC-M4B2' }) });
    expect(own.reasonCodes).toEqual(['trigger_bin_small_m15']);
    expect(own.holds).toEqual([expect.objectContaining({ kind: 'bin', existing: false })]);
    expect(holdsOf(db).map(h => h.runId).sort()).toEqual(['PSIM-RUNA', 'PSIM-RUNB']);
    const [sameRun] = await decide(ex, { band: 'low', c: other({ checkoutId: 'CHK-EXEC-M4B3', ts: '2026-12-10T12:06:00.000Z' }) });
    expect(sameRun.heldBy).toEqual([{ holdId: own.holds[0].holdId, kind: 'bin' }]);
  });
  it('M4: a non-simulated checkout never matches a simulated hold, and live holds match live checkouts', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    await decide(ex, { band: 'low', raw: { device_cards_h24: 6 } });   // simulated hold, run PSIM-EXEC
    const live = (over) => checkout({ runId: null, simulated: false, ts: '2026-12-10T12:30:00.000Z', ...over });
    expect(await decide(ex, { band: 'low', c: live({ checkoutId: 'CHK-EXEC-M4L1' }) })).toEqual([]);
    const [placed] = await decide(ex, { band: 'low', raw: { device_cards_h24: 6 }, c: live({ checkoutId: 'CHK-EXEC-M4L2' }) });
    expect(placed.holds).toEqual([expect.objectContaining({ kind: 'device', existing: false })]);
    const [m] = await decide(ex, { band: 'low', c: live({ checkoutId: 'CHK-EXEC-M4L3', ts: '2026-12-10T12:40:00.000Z' }) });
    expect(m.heldBy).toEqual([{ holdId: placed.holds[0].holdId, kind: 'device' }]);
    expect(await decide(ex, { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-M4S1', runId: 'PSIM-OTHER', ts: '2026-12-10T12:45:00.000Z' }) })).toEqual([]);
  });
});

describe('fix round 2 (N1): an aborted decide / settle writes and audits nothing after the timeout', () => {
  /** A db whose call number `nth` of (op, table) waits for release(); the base write itself is not cancelled. */
  function gatedDb(op0, table0, nth) {
    const base = fakeQueryDb();
    let release;
    const gate = new Promise(r => { release = r; });
    const counts = {};
    const wrap = (op) => async (table, ...rest) => {
      const k = `${op}:${table}`;
      counts[k] = (counts[k] || 0) + 1;
      if (op === op0 && table === table0 && counts[k] === nth) await gate;
      return base[op](table, ...rest);
    };
    return { db: { ...base, ...Object.fromEntries(['query', 'getById', 'insert', 'update'].map(op => [op, wrap(op)])) }, base, release: () => release() };
  }
  const tick = () => new Promise(r => setTimeout(r, 30));
  const exOf = (db, audit) => new PaymentsExecutor({ getDb: () => db, getRegistry: () => registry('block'), getControls: () => controlsOff, getAudit: () => audit, config: ACTIONS_V1, log: () => {}, timeoutMs: 30 });
  const rowsOf = (base, t) => [...(base.tables.get(t)?.values() || [])].map(x => x.data);
  const opsAfter = (base, from) => base.calls.slice(from).filter(c => c.op === 'insert' || c.op === 'update');

  it('reviewer reproduction: a hold read hangs after the row write; settle sets merchant; the late resolve never reverts it and emits nothing', async () => {
    const { db, base, release } = gatedDb('query', 'pay_holds', 4);   // 3 match reads, then the first hold read in _placeHolds
    const audit = { record: vi.fn(async () => {}) };
    const ex = exOf(db, audit);
    expect(await decide(ex, { band: 'low', raw: { device_cards_h24: 9 } })).toEqual([]);
    expect(ex.status()).toMatchObject({ failed: 1, lastFailureCode: 'decide_timeout' });
    const issuer = { eventId: 'PIE-N1-000001', decision: 'approved', threeDS: 'not_attempted', liabilityShift: false };
    expect(await ex.settleLiability(checkout({ issuer }))).toBe(1);
    const audits = audit.record.mock.calls.length;
    const from = base.calls.length;
    release(); await tick();
    const [row] = rowsOf(base, 'pay_actions');
    expect(row.liability).toMatchObject({ carrier: 'merchant', issuerEventId: 'PIE-N1-000001' });
    expect(rowsOf(base, 'pay_holds')).toEqual([]);
    expect(opsAfter(base, from)).toEqual([]);
    expect(audit.record.mock.calls.length).toBe(audits);
  });
  it('row insert: aborted during the idempotency read -> no action row is ever written', async () => {
    const { db, base, release } = gatedDb('getById', 'pay_actions', 1);
    const ex = exOf(db, null);
    expect(await decide(ex, { band: 'critical' })).toEqual([]);
    release(); await tick();
    expect(rowsOf(base, 'pay_actions')).toEqual([]);
    expect(ex.status()).toMatchObject({ failed: 1, decided: 0, executed: 0 });
  });
  it('audit: aborted while the row insert is in flight -> the row lands, but no audit entry and no decided/executed count', async () => {
    const { db, base, release } = gatedDb('insert', 'pay_actions', 1);
    const audit = { record: vi.fn(async () => {}) };
    const ex = exOf(db, audit);
    expect(await decide(ex, { band: 'low', raw: { device_cards_h24: 9 } })).toEqual([]);
    release(); await tick();
    expect(rowsOf(base, 'pay_actions')).toHaveLength(1);
    expect(rowsOf(base, 'pay_holds')).toEqual([]);   // no hold without its audit entry
    expect(audit.record).not.toHaveBeenCalled();
    expect(ex.status()).toMatchObject({ failed: 1, decided: 0, executed: 0, rollupPending: 0 });
  });
  it('hold insert: aborted inside place (before its insert) -> no hold row', async () => {
    const { db, base, release } = gatedDb('getById', 'pay_holds', 1);
    const audit = { record: vi.fn(async () => {}) };
    const ex = exOf(db, audit);
    expect(await decide(ex, { band: 'low', raw: { device_cards_h24: 9 } })).toEqual([]);
    const from = base.calls.length;
    release(); await tick();
    expect(rowsOf(base, 'pay_holds')).toEqual([]);
    expect(opsAfter(base, from)).toEqual([]);
    expect(audit.record).toHaveBeenCalledTimes(1);   // the row's own audit entry, emitted with the row before the timeout
  });
  it('post-hold update: aborted during the fresh read -> the row is never updated late', async () => {
    const { db, base, release } = gatedDb('getById', 'pay_actions', 2);   // 1: idempotency read, 2: fresh read before the merge
    const ex = exOf(db, null);
    expect(await decide(ex, { band: 'low', raw: { device_cards_h24: 9 } })).toEqual([]);
    const from = base.calls.length;
    release(); await tick();
    expect(opsAfter(base, from)).toEqual([]);
    expect(rowsOf(base, 'pay_holds')).toHaveLength(1);
    expect(rowsOf(base, 'pay_actions')[0].actionId).toBe(rowsOf(base, 'pay_holds')[0].actionId);
  });
  it('settle: aborted during the row read -> no liability write after the timeout', async () => {
    const { db, base, release } = gatedDb('query', 'pay_actions', 1);
    const ex = exOf(db, null);
    await base.insert('pay_actions', 'action_id', 'PAC-' + 'q'.repeat(20), { actionId: 'PAC-' + 'q'.repeat(20), checkoutId: 'CHK-EXEC-000001', liability: { carrier: 'pending', basis: 'issuer_pending', threeDS: null, issuerEventId: null, settledAt: null } });
    expect(await ex.settleLiability(checkout({ issuer: { eventId: 'PIE-N1-000002', decision: 'declined', threeDS: null, liabilityShift: false } }))).toBe(0);
    const from = base.calls.length;
    release(); await tick();
    expect(opsAfter(base, from)).toEqual([]);
    expect(rowsOf(base, 'pay_actions')[0].liability.carrier).toBe('pending');
    expect(ex.status()).toMatchObject({ failed: 1, lastFailureCode: 'decide_timeout', liabilitySettled: 0 });
  });
  it('the post-hold update merges holds and reason codes onto a fresh read (a concurrent liability write survives)', async () => {
    const base = fakeQueryDb();
    const db = { ...base, insert: async (t, pk, id, data) => {
      await base.insert(t, pk, id, data);
      if (t === 'pay_holds') {   // a concurrent writer settles the action row while its holds are being placed
        const row = base.tables.get('pay_actions').get(data.actionId).data;
        await base.update('pay_actions', pk, data.actionId, { ...row, liability: { carrier: 'merchant', basis: 'no_shift', threeDS: null, issuerEventId: 'PIE-N1-000003', settledAt: '2026-12-10T12:00:01.000Z' } });
      }
    } };
    const [r] = await decide(make({ db, mode: 'block' }), { band: 'low', raw: { device_cards_h24: 9 } });
    const row = base.tables.get('pay_actions').get(r.actionId).data;
    expect(row.liability).toMatchObject({ carrier: 'merchant', issuerEventId: 'PIE-N1-000003' });
    expect(row.holds).toEqual([expect.objectContaining({ kind: 'device', existing: false })]);
    expect(row.reasonCodes).toEqual(['trigger_device_cards_h24']);
  });
});

describe('drain (review M2, Task 5)', () => {
  it('waits for every item queued before the call, bounded by timeoutMs', async () => {
    const db = fakeQueryDb({ slow: true });
    const ex = new PaymentsExecutor({ getDb: () => db, getRegistry: () => registry(), getControls: () => controlsOff, config: ACTIONS_V1, log: () => {} });
    const done = [];
    ex.decide({ checkout: checkout(), score: score(), band: 'grey', raw: null }).then(() => done.push('decide'));
    expect(await ex.drain({ timeoutMs: 2000 })).toBe('drained');
    expect(done).toEqual(['decide']);
    expect(ex.status().queueDepth).toBe(0);
    const hung = { ...fakeQueryDb(), getById: () => new Promise(() => {}) };
    const ex2 = new PaymentsExecutor({ getDb: () => hung, getRegistry: () => registry(), getControls: () => controlsOff, config: ACTIONS_V1, log: () => {} });
    ex2.decide({ checkout: checkout(), score: score(), band: 'grey', raw: null });
    expect(await ex2.drain({ timeoutMs: 20 })).toBe('timeout');
  });
});

describe('step hooks (final fix I1)', () => {
  it('onStart fires when the item itself starts (after the items queued before it), in call order', async () => {
    const base = fakeQueryDb();
    const db = { ...base, insert: async (...a) => { await new Promise(r => setTimeout(r, 30)); return base.insert(...a); } };
    const ex = make({ db });
    const events = [];
    const a = ex.decide({ checkout: checkout(), score: score(), band: 'grey', raw: null }, { onStart: () => events.push('start-1') }).then(() => events.push('end-1'));
    const b = ex.settleLiability({ ...checkout(), issuer: { eventId: 'PIE-EXEC-000001', decision: 'approved', threeDS: 'frictionless', liabilityShift: true } }, { onStart: () => events.push('start-2') }).then(() => events.push('end-2'));
    expect(events).toEqual([]);   // enqueued synchronously, started later
    await Promise.all([a, b]);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
    expect(ex.status().liabilitySettled).toBe(1);
  });
  it('a throwing hook never breaks the queue', async () => {
    const ex = make();
    const r = await ex.decide({ checkout: checkout(), score: score(), band: 'grey', raw: null }, { onStart: () => { throw new Error('x'); } });
    expect(r.map(x => x.policyId)).toEqual([P.THREE_DS]);
  });
});
