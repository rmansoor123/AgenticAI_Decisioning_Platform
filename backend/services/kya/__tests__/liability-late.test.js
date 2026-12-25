// backend/services/kya/__tests__/liability-late.test.js — plan K4 Task 4, fix round 2: a posting of an abandoned recovery that lands after a later
// recovery is found; a landed debit is a way on although the dispute is gone; the confirmed amount is the recovered one.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current, initializeDb: async () => 'postgres' }));
const { liabilityWorld, OUTSIDE, HASHER, OP, ANA, BEN, CAZ, NOW } = await import('./helpers/liability-world.js');
const { ReserveLedger, postingKeyFor } = await import('../liability/reserve-ledger.js');
const { SLOW_PER_SWEEP } = await import('../liability/service.js');
const { summarise, readCase } = await import('../liability/views.js');

const LATE = 'earlier_recovery_posted';
const OP2 = 'KOP-BBBBBBBBBBBBBBBB';
const DAN = { reviewerId: 'dan' };
let w; let d;
const ledger = () => w.rows('financial_ledger');
const net = (account) => ledger().filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
const breakLedger = (when) => { dbRef.current = { ...w.db, insert: async (t, pk, id, r) => { if (t === 'financial_ledger' && when(id)) throw new Error('db down'); return w.db.insert(t, pk, id, r); } }; return () => { dbRef.current = w.db; }; };
async function interrupted(missing, reviewer = BEN) { const repair = breakLedger(id => id.endsWith(missing)); await expect(w.recover(d, reviewer)).rejects.toThrow('db down'); repair(); }
const reopen = async (reviewer = ANA) => w.svc.reopen({ ...(await w.at(d)), reasonCode: 'new_evidence', reviewer });
const again = async (party = 'operator', reviewers = [ANA, BEN]) => { for (const reviewer of reviewers) await w.svc.confirm({ ...(await w.at(d)), party, reasonCode: 'override_documented', reviewer }); };
const detail = () => w.row(d).then(({ liabilityId }) => readCase({ service: w.svc, liabilityId, nowMs: w.now }));
/** A recovery that was given up before anything of it was in the ledger; -> what its lost write would post. */
async function givenUp() { await interrupted(''); const posting = w.svc._posting(await w.row(d), 'recovery'); await reopen(); return posting; }
const arrive = (posting, legs = 2) => w.svc.ledger.post(posting).then(() => { if (legs === 1) w.db.tables.get('financial_ledger').delete(`LED-${posting.postingKey}-C`); });
/** The documented step: finish the late pair, then post its reversal, both under the keys the case gives. */
const giveBack = async (reviewerId = 'dan') => {
  const { liabilityId, simulated } = await w.row(d); const reserve = new ReserveLedger({ getDb: () => dbRef.current, hasher: HASHER });
  const { seq, operatorId, amountCents } = (await w.row(d)).recovery.earlier.find(e => e.late === 'taken');
  for (const kind of ['recovery', 'reversal']) await reserve.post({ kind, postingKey: postingKeyFor(kind, liabilityId, String(seq)), operatorId, amountCents, simulated, reviewerId });
};
/** The step of CLAUDE.md as it is written there: only its two placeholders are filled in, and its imports go through this file's. */
async function stepOfTheManual({ liabilityId, reviewerId }) {
  const manual = readFileSync(new URL('../../../../CLAUDE.md', import.meta.url), 'utf8');
  const code = manual.split('**Giving back a late posting by hand.**')[1].match(/```js\n([\s\S]*?)```/)[1].replaceAll('<liability id>', liabilityId).replaceAll('<your reviewer id>', reviewerId);
  const modules = {
    './backend/node_modules/dotenv/config.js': async () => ({}), './backend/shared/common/database-factory.js': () => import('../../../shared/common/database-factory.js'), './backend/services/kya/hash-key.js': () => import('../hash-key.js'),
    './backend/agents/core/agent-identity/hashing.js': () => import('../../../agents/core/agent-identity/hashing.js'), './backend/services/kya/liability/reserve-ledger.js': () => import('../liability/reserve-ledger.js')
  };
  const said = []; const AsyncFunction = (async () => {}).constructor;
  await new AsyncFunction('load', 'console', `'use strict';${code.replaceAll('import(', 'load(')}`)((name) => modules[name](), { log: (...a) => said.push(a.join(' ')) });
  return said;
}
beforeEach(async () => { w = liabilityWorld({ dbRef }); await w.operator(); await w.deposit(200); d = w.dispute(1); await w.svc.sweep(); await w.confirm(d); });

describe('the step by hand, as CLAUDE.md gives it', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  it.each([['the pair', 2], ['its debit only', 1]])('%s: given back once, whatever is repeated; the next sweep clears the flag', async (_n, legs) => {
    vi.stubEnv('KYA_HASH_KEY', 'ab'.repeat(32)); const late = await givenUp(); await again(); await w.recover(d, CAZ); await arrive(late, legs); await w.svc.sweep();
    const { liabilityId, attentionCodes } = await w.row(d); expect(attentionCodes).toEqual([LATE]); const before = net('OPERATOR_RESERVE');
    expect(await stepOfTheManual({ liabilityId, reviewerId: 'dan' })).toEqual([`1 recovery ${legs === 2 ? 'exists' : 'completed'}`, '1 reversal posted']);
    expect(net('OPERATOR_RESERVE')).toBe(before + 4999); const rows = JSON.stringify(ledger());
    expect(await stepOfTheManual({ liabilityId, reviewerId: 'dan' })).toEqual(['1 recovery exists', '1 reversal exists']); expect(JSON.stringify(ledger())).toBe(rows);
    expect(ledger().filter(r => r.metadata.reviewerId === 'dan').map(r => r.transactionType)).toEqual(['OPERATOR_RECOVERY_REVERSAL', 'OPERATOR_RECOVERY_REVERSAL']);
    await w.svc.sweep(); expect(await w.row(d)).toMatchObject({ attentionCodes: [], recovery: { earlier: [{ late: 'given_back' }] } });
    expect(await stepOfTheManual({ liabilityId, reviewerId: 'dan' })).toEqual([]);   // nothing is left to give back
  });
  it('with another hash key it stops before it writes', async () => {
    vi.stubEnv('KYA_HASH_KEY', 'cd'.repeat(32)); const late = await givenUp(); await again(); await w.recover(d, CAZ); await arrive(late); await w.svc.sweep(); const rows = JSON.stringify(ledger());
    await expect(stepOfTheManual({ liabilityId: (await w.row(d)).liabilityId, reviewerId: 'dan' })).rejects.toMatchObject({ code: 'posting_conflict' }); expect(JSON.stringify(ledger())).toBe(rows);
  });
});

describe('a posting of an abandoned recovery lands after a later recovery', () => {
  it.each([['the pair', 2], ['its debit only', 1]])('%s: flagged once, shown with its operator, counted as taken, in every later status', async (_n, legs) => {
    const late = await givenUp(); await again(); await w.recover(d, CAZ);
    expect((await w.row(d)).recovery.earlier).toEqual([{ seq: 1, operatorId: OP, runId: null, amountCents: 4999, outcome: 'abandoned' }]);
    await w.svc.sweep(); expect((await w.row(d)).attentionCodes).toEqual([]);
    await arrive(late, legs); await w.svc.sweep();
    expect(await w.row(d)).toMatchObject({ status: 'recovered', attention: LATE, attentionCodes: [LATE], recovery: { seq: 2, status: 'posted' } });
    expect((await detail()).recovery.earlier).toEqual([{ seq: 1, operatorId: OP, amountCents: 4999, outcome: 'abandoned', late: 'taken' }]);
    expect(await summarise({ service: w.svc, nowMs: w.now })).toMatchObject({ recoveredCents: 9998, reversedCents: 0 });
    const writes = w.writes(); const rows = ledger().length; await w.svc.sweep(); expect([w.writes(), ledger().length]).toEqual([writes, rows]);
    await w.reverse(d, ANA); await w.svc.sweep(); expect(await w.row(d)).toMatchObject({ status: 'reversed', attentionCodes: [LATE] });
    await reopen(); await w.svc.sweep(); expect(await w.row(d)).toMatchObject({ status: 'proposed', attentionCodes: [LATE] });
    await again('platform'); await w.svc.sweep(); expect(await w.row(d)).toMatchObject({ status: 'confirmed', attentionCodes: [LATE] });
  });
  it('it is found on the reserve it was posted on, also when the case names another operator now', async () => {
    const late = await givenUp(); await w.operator({ operatorId: OP2 }); await w.deposit(100, 'deposit-0002', OP2);
    d.operatorId = OP2; w.facts[d.disputeId] = { ...OUTSIDE, codes: ['mandate_expired'] }; await w.svc.sweep(); await again(); await w.recover(d, CAZ);
    await arrive(late); await w.svc.sweep();
    expect(await w.row(d)).toMatchObject({ operatorId: OP2, attentionCodes: [LATE], recovery: { operatorId: OP2, earlier: [{ operatorId: OP, late: 'taken' }] } }); expect(w.svc.status().sweepFailed).toBe(0);
  });
  it('it lands after a reversal: the next recovery is refused, or the loss would be taken twice; after the documented step it goes on', async () => {
    const late = await givenUp(); await again(); await w.recover(d, CAZ); await w.reverse(d, ANA); await w.svc.reopen({ ...(await w.at(d)), reasonCode: 'recovery_reversed', reviewer: ANA }); await again();
    await arrive(late, 1); const rows = ledger().length;
    await expect(w.recover(d, CAZ)).rejects.toMatchObject({ code: LATE, status: 409 }); expect(ledger()).toHaveLength(rows); expect((await w.row(d)).attentionCodes).toEqual([LATE]);
    await giveBack(); await w.svc.sweep();
    expect(await w.row(d)).toMatchObject({ attention: null, attentionCodes: [], recovery: { earlier: [{ seq: 1, outcome: 'abandoned', late: 'given_back' }] } });
    expect(await summarise({ service: w.svc, nowMs: w.now })).toMatchObject({ recoveredCents: 9998, reversedCents: 9998 });
    expect((await w.recover(d, CAZ)).status).toBe('recovered'); expect([net('OPERATOR_RESERVE'), net('FRAUD_LOSS')]).toEqual([15001, 4999]);
  });
  it('a recovery that is started but not in the ledger does not go on either', async () => {
    const late = await givenUp(); await again(); await interrupted('', CAZ); await arrive(late);
    await expect(w.recover(d, CAZ)).rejects.toMatchObject({ code: LATE }); expect(net('OPERATOR_RESERVE')).toBe(15001);
  });
  it.each(['reversal', 'recovery'])('without one half of the %s it is not given back', async (kind) => {
    const late = await givenUp(); await again(); await w.recover(d, CAZ); await arrive(late); await w.svc.sweep(); await giveBack();
    w.db.tables.get('financial_ledger').delete(`LED-${postingKeyFor(kind, (await w.row(d)).liabilityId, '1')}-C`);
    await w.svc.sweep(); expect((await w.row(d)).attentionCodes).toEqual([LATE]);
  });
  it('a reversed case is looked at for this alone: changed evidence is no flag on it', async () => {
    const late = await givenUp(); await again(); await w.recover(d, CAZ); await w.reverse(d, ANA); await arrive(late); w.facts[d.disputeId] = { ...OUTSIDE, hijackSignal: true };
    await w.svc.sweep(); expect((await w.row(d)).attentionCodes).toEqual([LATE]);
  });
  it('a case confirmed for another party is looked at every time, not in turn', () => {
    const row = (n, recovery = null) => ({ liabilityId: `KLB-${String(n).padStart(4, '0')}`, confirmed: { party: 'platform' }, recovery });
    const slow = Array.from({ length: SLOW_PER_SWEEP }, (_, i) => row(i)); const c = row(9999, { status: 'posted', earlier: [{ seq: 1, outcome: 'abandoned' }] });
    expect(w.svc._due('confirmed', [...slow, c])).toHaveLength(SLOW_PER_SWEEP + 1);
  });
  it('it cannot be read: counted as a failure, and the rest of the case is followed all the same', async () => {
    const late = await givenUp(); await again(); await w.recover(d, CAZ); d.state = 'won';
    dbRef.current = { ...w.db, getById: async (t, pk, id) => { if (t === 'financial_ledger' && id.startsWith(`LED-${late.postingKey}`)) throw new Error('db down'); return w.db.getById(t, pk, id); } };
    await w.svc.sweep(); expect((await w.row(d)).attentionCodes).toEqual(['recovery_basis_gone']); expect(w.svc.status().sweepFailed).toBe(1);
  });
  it('U8: a case of an earlier run is not touched', async () => {
    const late = await givenUp(); await again(); await w.recover(d, CAZ); await arrive(late);
    await w.stores.liability.update({ ...(await w.row(d)), runId: 'KSIM-3030_20261221T1300' }); w.svc = w.build();
    const writes = w.writes(); await w.svc.sweep(); expect(w.writes()).toBe(writes);
  });
});

describe('N1: the dispute is gone and the debit of the given-up recovery has landed', () => {
  it('two reviewers confirm the reopened case, a third finishes the recovery, another gives it back', async () => {
    await arrive(await givenUp(), 1); w.disputes.length = 0; await w.svc.sweep();
    const confirm = async (reviewer) => w.svc.confirm({ ...(await w.at(d)), party: 'operator', reasonCode: 'evidence_reviewed', reviewer });
    expect((await confirm(ANA)).pendingSecondReview).toBe(true); await expect(confirm(ANA)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    expect((await confirm(BEN)).status).toBe('confirmed'); expect((await w.row(d)).confirmed).toMatchObject({ firstReviewerId: 'ana', reviewerId: 'ben', lossCents: null });
    expect(await w.recover(d, CAZ)).toMatchObject({ status: 'recovered', amountCents: 4999 }); expect((await w.reverse(d, ANA)).status).toBe('reversed');
    expect([net('OPERATOR_RESERVE'), net('FRAUD_LOSS')]).toEqual([20000, 0]);
  });
  it('without the debit, or without a reopening, a missing dispute still stops it', async () => {
    await givenUp(); const e = w.dispute(2); await w.svc.sweep(); w.disputes.length = 0;
    for (const x of [d, e]) await expect(w.confirm(x)).rejects.toMatchObject({ code: 'dispute_not_found', status: 404 });
  });
});

describe('the amount that was confirmed', () => {
  const amount = (cents) => Object.assign(d, { amountCents: cents, loss: { ...d.loss, amountCents: cents } });
  it('is stored with the confirmation, and shown', async () => { expect((await w.row(d)).confirmed.lossCents).toBe(4999); expect((await detail()).confirmed.lossCents).toBe(4999); });
  it('another settled amount later: refused and flagged, nothing is written to the ledger; the same amount again goes', async () => {
    amount(5000); await expect(w.recover(d)).rejects.toMatchObject({ code: 'recovery_amount_changed', status: 409 });
    expect(await w.row(d)).toMatchObject({ attentionCodes: ['recovery_amount_changed'], recovery: null }); expect(ledger()).toHaveLength(2);
    amount(4999); expect((await w.recover(d)).status).toBe('recovered'); expect((await w.row(d)).attentionCodes).toEqual([]);
  });
  it('reopened and confirmed again, the new amount is taken', async () => {
    amount(5000); await expect(w.recover(d)).rejects.toMatchObject({ code: 'recovery_amount_changed' });
    await reopen(); await again(); expect(await w.recover(d, CAZ)).toMatchObject({ status: 'recovered', amountCents: 5000 });
  });
  it.each([['open', { state: 'submitted', settled: false, loss: null }], ['lost and not booked', { loss: { lossId: 'x', amountCents: 4999, posted: false } }]])('a dispute that is %s when it is confirmed has none, and the loss that settles is taken', async (_n, over) => {
    const e = w.dispute(2, over); await w.svc.sweep(); await w.confirm(e); expect((await w.row(e)).confirmed.lossCents).toBeNull();
    Object.assign(e, { state: 'lost', settled: true, loss: { lossId: 'x', amountCents: 4999, posted: true } }); expect((await w.recover(e)).status).toBe('recovered');
  });
});

describe('who, when and what is counted', () => {
  it('the audit entry of a second approval names the first reviewer', async () => {
    const e = w.dispute(2); await w.svc.sweep(); for (const reviewer of [ANA, BEN]) await w.svc.confirm({ ...(await w.at(e)), party: 'platform', reasonCode: 'override_documented', reviewer });
    expect(w.audit.at(-1)).toMatchObject({ type: 'kya.liability_confirmed', actor: 'ben', summary: { override: true, firstReviewer: 'ana' } });
  });
  it('a first approval dated in the future does not count, and is shown as such; the next click is a first one', async () => {
    const e = w.dispute(2); await w.svc.sweep(); const go = async (reviewer) => w.svc.confirm({ ...(await w.at(e)), party: 'platform', reasonCode: 'override_documented', reviewer });
    const seen = async () => { const { pendingApproval, futureApproval } = await readCase({ service: w.svc, liabilityId: (await w.row(e)).liabilityId, nowMs: w.now }); return { pendingApproval, futureApproval }; };
    w.now = NOW + 60000; await go(ANA); expect(await seen()).toMatchObject({ pendingApproval: { reviewerId: 'ana' }, futureApproval: null });
    w.now = NOW; expect(await seen()).toEqual({ pendingApproval: null, futureApproval: { party: 'platform', reviewerId: 'ana', reasonCode: 'override_documented', at: new Date(NOW + 60000).toISOString() } });
    expect((await go(BEN)).pendingSecondReview).toBe(true); expect(await seen()).toMatchObject({ pendingApproval: { reviewerId: 'ben' }, futureApproval: null });
    w.now = NOW + 60000; expect((await go(ANA)).status).toBe('confirmed');
  });
  it('neither who started a recovery nor who completed it gives it back', async () => {
    await interrupted('C'); await w.recover(d, DAN); expect((await w.row(d)).recovery).toMatchObject({ reviewerId: 'ben', completedBy: 'dan' });
    for (const reviewer of [BEN, DAN]) await expect(w.reverse(d, reviewer)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    expect((await w.reverse(d, CAZ)).status).toBe('reversed');
  });
  it.each([['finishing a half pair', async () => { await interrupted('C'); return () => w.recover(d); }], ['a new recovery', async () => () => w.recover(d)], ['a reversal', async () => { await w.recover(d); return () => w.reverse(d); }], ['a deposit', async () => () => w.deposit(5, 'deposit-0005')]])('%s that waited for the reserve when the service stopped writes nothing', async (_n, scene) => {
    const go = await scene(); const before = JSON.stringify([...w.db.tables]);
    let open; const held = w.svc.withLock(`reserve:${OP}`, () => new Promise(r => { open = r; }));
    const refused = expect(go()).rejects.toMatchObject({ code: 'stopped', status: 503 }); await new Promise(r => setTimeout(r, 5));
    await w.svc.stop(); open(); await held; await refused; expect(JSON.stringify([...w.db.tables])).toBe(before);
  });
  it('a reserve below zero is flagged on a case whose recovery is only half posted', async () => {
    await interrupted('C'); for (const r of ledger()) if (r.metadata.postingKind === 'deposit') r.amount = 1;
    await w.svc.sweep(); expect((await w.row(d)).attentionCodes).toEqual(['recovery_half_posted', 'reserve_negative']);
  });
});
