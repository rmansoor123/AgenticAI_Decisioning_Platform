// plan K2 Task 4: money. A reservation is given back only for the checkout that made it, on a known final outcome, once. Real
// MandateService (one lock for reserving and settling), real verification rows; memory db with yielding calls.
import { describe, it, expect, vi } from 'vitest';
import { k2World, NOW, RUN } from './helpers/k2-world.js';
import { newRequestId, checkoutIdFor } from '../ids.js';

/** What the mandate's live reservations hold; it must equal spentCents at every moment. */
const live = (m) => Object.values(m.reservations).reduce((sum, r) => sum + (r.state === 'released' ? 0 : r.amountCents), 0);
async function verified(opts = {}) {
  const w = k2World(); const mandateId = await w.addMandate(opts.mandate);
  const c = await w.checkout({ mandateId, amountCents: 400, ...opts.checkout });
  await w.verification.ingest(c.requestId);
  const state = async () => { const m = await w.stores.mandates.get(mandateId); const v = await w.verification.byRequest(c.requestId); return [m.spentCents, m.reservations[c.row.reservationId]?.state ?? 'held', v.outcome]; };
  return { w, mandateId, c, state };
}

describe('outcomes', () => {
  it.each([['approved', 'settled', 400], ['declined', 'released', 0], ['not_authorized', 'released', 0]])('%s -> %s', async (decision, outcome, spent) => {
    const { w, c, state } = await verified();
    w.advance(5000);
    expect(await w.settlement.onIssuer(w.issuer(c, decision))).toBe(outcome);
    expect(await state()).toEqual([spent, outcome, outcome]);
    expect((await w.verification.byRequest(c.requestId)).outcomeAt).toBe(new Date(NOW + 5000).toISOString());
    // a repeat writes nothing
    const before = w.db.calls.filter(x => x.op === 'update').length;
    expect(await w.settlement.onIssuer(w.issuer(c, decision))).toBe('unchanged');
    expect(w.db.calls.filter(x => x.op === 'update')).toHaveLength(before);
  });
  it('the first final outcome stands; the other one is recorded as a conflict and moves no money', async () => {
    for (const [first, second, spent, stateName] of [['approved', 'declined', 400, 'settled'], ['declined', 'approved', 0, 'released']]) {
      const { w, c, state } = await verified();
      await w.settlement.onIssuer(w.issuer(c, first));
      expect(await w.settlement.onIssuer(w.issuer(c, second))).toBe('conflict');
      expect(await state()).toEqual([spent, stateName, 'conflict']);
      expect(await w.settlement.onIssuer(w.issuer(c, first))).toBe('unchanged');
      expect(await state()).toEqual([spent, stateName, 'conflict']);
    }
  });
  it('an outcome whose verification update failed is completed by a repeat, without moving money again', async () => {
    const { w, c, state } = await verified();
    const real = w.db.update; w.db.update = async (t, ...a) => { if (t === 'kya_verifications') throw Object.assign(new Error('SECRET'), { code: 'ECONNREFUSED' }); return real(t, ...a); };
    expect(await w.settlement.onIssuer(w.issuer(c, 'declined'))).toBe('failed');
    expect(await state()).toEqual([0, 'released', null]);
    w.db.update = real;
    expect(await w.settlement.onIssuer(w.issuer(c, 'declined'))).toBe('unchanged');
    expect(await state()).toEqual([0, 'released', 'released']);
    expect(w.settlement.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNREFUSED' });
    expect(w.logs.join()).not.toContain('SECRET');
  });
  it('works on a revoked and on an expired mandate', async () => {
    for (const change of [{ status: 'revoked' }, { expiresAt: new Date(NOW - 1).toISOString() }]) {
      const { w, mandateId, c, state } = await verified();
      await w.stores.mandates.update({ ...(await w.stores.mandates.get(mandateId)), ...change });
      expect(await w.settlement.onIssuer(w.issuer(c, 'declined'))).toBe('released');
      expect(await state()).toEqual([0, 'released', 'released']);
      expect(await w.stores.mandates.get(mandateId)).toMatchObject(change);
    }
  });
});

describe('what never releases anything', () => {
  it.each([
    ['another run', { runId: 'KSIM-3048_20261221T1200' }, 'mismatch'], ['no run', { runId: undefined }, 'mismatch'], ['not simulated', { simulated: false }, 'mismatch'],
    ['a pending decision', { decision: 'pending' }, 'invalid'], ['no decision', { decision: undefined }, 'invalid'], ['a decision that is an object member', { decision: 'constructor' }, 'invalid'],
    ['a Payments simulator checkout', { checkoutId: 'CHK-ABCDEF-000001' }, 'notAgent'], ['no checkout', { checkoutId: undefined }, 'notAgent'], ['a list as checkout', { checkoutId: ['CHK-AAAAAAAAAAAAAAAA'] }, 'notAgent'],
    ['a checkout nobody verified', { checkoutId: checkoutIdFor(newRequestId()) }, 'unknown']
  ])('%s', async (_name, over, status) => {
    const { w, c, state } = await verified();
    const calls = w.db.calls.length;
    expect(await w.settlement.onIssuer(w.issuer(c, 'declined', over))).toBe(status);
    if (status === 'notAgent') expect(w.db.calls).toHaveLength(calls);   // almost every issuer event: no read
    expect(w.settlement.status()[status]).toBe(1);
    expect(await state()).toEqual([400, 'held', null]);
  });
  it('an event that is no object', async () => {
    const { w, state } = await verified();
    for (const e of [null, undefined, 'x', []]) expect(await w.settlement.onIssuer(e)).toBe('notAgent');
    expect(await state()).toEqual([400, 'held', null]);
  });
  it('a duplicate purchase\'s checkout does not touch the first one\'s reservation, nor does a refused one', async () => {
    const { w, mandateId, state } = await verified({ checkout: { ref: 'same_ref_1' } });
    const again = await w.checkout({ mandateId, amountCents: 400, ref: 'same_ref_1' });
    const refused = await w.checkout({ mandateId, amountCents: 501 });
    for (const x of [again, refused]) { await w.verification.ingest(x.requestId); expect(await w.settlement.onIssuer(w.issuer(x, 'declined'))).toBe('noReservation'); }
    expect(await state()).toEqual([400, 'held', null]);
  });
  it('settle() names the request that made the reservation, or changes nothing', async () => {
    const { w, mandateId, c, state } = await verified();
    const settle = (over) => w.mandates.settle({ mandateId, reservationId: c.row.reservationId, requestId: c.requestId, outcome: 'released', ...over });
    expect(await settle({ requestId: newRequestId() })).toBe('not_found');
    expect(await settle({ reservationId: 'KRS-AAAAAAAAAAAAAAAA' })).toBe('not_found');
    expect(await settle({ mandateId: 'KMD-AAAAAAAAAAAAAAAA' })).toBe('not_found');
    expect(await settle({ outcome: 'refunded' })).toBe('invalid');
    expect(await settle({ mandateId: undefined })).toBe('invalid');
    expect(await state()).toEqual([400, 'held', null]);
  });
});

describe('racing', () => {
  it('20 checkouts against 10 releases never exceed the cap, and spentCents is what the live reservations hold', async () => {
    for (let round = 0; round < 5; round++) {
      const w = k2World(); const mandateId = await w.addMandate({ cap: 1000, per: 100 });
      const first = [];
      for (let i = 0; i < 10; i++) { const c = await w.checkout({ mandateId, amountCents: 100 }); await w.verification.ingest(c.requestId); first.push(c); }
      const seen = []; const put = w.db.update;
      w.db.update = (t, ...a) => { if (t === 'kya_mandates') seen.push([a[2].spentCents, live(a[2])]); return put(t, ...a); };
      const buys = Array.from({ length: 20 }, () => () => w.checkout({ mandateId, amountCents: 100 }));
      const releases = first.flatMap(c => [() => w.settlement.onIssuer(w.issuer(c, 'declined')), () => w.settlement.onIssuer(w.issuer(c, 'declined'))]);
      const jobs = [];
      for (let i = 0; i < 20; i++) jobs.push(...(round % 2 ? [buys[i], releases[i]] : [releases[i], buys[i]]));
      // each starts some event-loop turns after the last one, so that checkouts queue before, between and behind the releases
      const turns = async (k) => { for (let i = 0; i < k; i++) await new Promise(r => setImmediate(r)); };
      const results = await Promise.all(jobs.map((j, i) => turns(i * round).then(j)));
      const bought = results.filter(r => r.row?.verdict === 'verified').length;
      const m = await w.stores.mandates.get(mandateId);
      for (const [spent, held] of seen) { expect(spent).toBe(held); expect(spent).toBeLessThanOrEqual(1000); }
      expect(m.spentCents).toBe(live(m));
      if (round > 0) expect(bought).toBeGreaterThan(0);
      expect(bought).toBeLessThanOrEqual(10);
      expect(m.spentCents).toBe(bought * 100);
      expect(Object.values(m.reservations).filter(r => r.state === 'released')).toHaveLength(10);
    }
  });
  it('approve and decline at once: one of them stands', async () => {
    const { w, c, state } = await verified();
    const results = await Promise.all(['approved', 'declined', 'approved'].map(d => w.settlement.onIssuer(w.issuer(c, d))));
    expect(results).toEqual(['settled', 'conflict', 'unchanged']);
    expect(await state()).toEqual([400, 'settled', 'conflict']);
  });
  it('a checkout on another mandate does not wait; the settlement behind a stuck one gives up waiting and still lands', async () => {
    const w = k2World({ settlement: { waitMs: 20 } });
    const [one, two] = [await w.addMandate({ name: 'one' }), await w.addMandate({ name: 'two' })];
    const c = await w.checkout({ mandateId: one }); await w.verification.ingest(c.requestId);
    let release; const stuck = w.mandates.withLock(one, () => new Promise((r) => { release = r; }));
    const settling = w.settlement.onIssuer(w.issuer(c, 'declined'));
    expect((await w.checkout({ mandateId: two })).row.verdict).toBe('verified');
    expect(await settling).toBe('failed');
    expect(w.settlement.status().lastFailureCode).toBe('settlement_timeout');
    release(); await stuck;
    await vi.waitFor(async () => expect((await w.verification.byRequest(c.requestId)).outcome).toBe('released'));
    expect((await w.stores.mandates.get(one)).spentCents).toBe(0);
  });
  it('the update of the verification keeps everything else of the row, read after the money moved', async () => {
    const { w, c } = await verified();
    const before = await w.verification.byRequest(c.requestId);
    await w.settlement.onIssuer(w.issuer(c, 'approved'));
    expect(await w.verification.byRequest(c.requestId)).toEqual({ ...before, outcome: 'settled', outcomeAt: before.ts, updatedAt: before.ts });
    expect(before.runId).toBe(RUN);
  });
});
