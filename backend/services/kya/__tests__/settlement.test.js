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

describe('a settlement that failed is completed later', () => {
  /** Makes `method` fail for a table while `broken.on`. */
  const breakable = (w, method, table) => { const broken = { on: true }; const real = w.db[method]; w.db[method] = async (t, ...a) => { if (t === table && broken.on) throw Object.assign(new Error('SECRET'), { code: 'ECONNREFUSED' }); return real(t, ...a); }; return broken; };
  it.each([['the read of the verification', 'getById', 'kya_verifications'], ['the read of the mandate', 'getById', 'kya_mandates'], ['the write of the mandate', 'update', 'kya_mandates'], ['the write of the outcome', 'update', 'kya_verifications']])('%s fails: kept, and tried again', async (_name, method, table) => {
    const { w, c, state } = await verified(); const broken = breakable(w, method, table);
    expect(await w.settlement.onIssuer(w.issuer(c, 'declined'))).toBe('failed');
    expect(w.settlement.status()).toMatchObject({ retryPending: 1, failed: 1 });
    expect(JSON.stringify([...w.settlement.kept])).not.toContain('SECRET');   // no account id is kept
    broken.on = false; await w.settlement.retry();
    expect(await state()).toEqual([0, 'released', 'released']);
    expect(w.settlement.status()).toMatchObject({ retryPending: 0, retried: 1, received: 1 });
  });
  it('after a retry that fails the next one waits 5 s; the others are not tried in vain', async () => {
    const { w, mandateId, c } = await verified(); const second = await w.checkout({ mandateId }); await w.verification.ingest(second.requestId);
    const broken = breakable(w, 'getById', 'kya_verifications');
    for (const x of [c, second]) await w.settlement.onIssuer(w.issuer(x, 'declined'));
    await w.settlement.retry(); expect(w.settlement.status().failed).toBe(3);
    broken.on = false; w.advance(4999); await w.settlement.retry();
    expect(w.settlement.status().retryPending).toBe(2);
    w.advance(1); await w.settlement.retry();
    expect(w.settlement.status()).toMatchObject({ retryPending: 0, released: 2 });
  });
  it('a later outcome is applied after the kept one, so the first still stands', async () => {
    const { w, c, state } = await verified(); const broken = breakable(w, 'update', 'kya_mandates');
    expect(await w.settlement.onIssuer(w.issuer(c, 'approved'))).toBe('failed');
    broken.on = false;
    expect(await w.settlement.onIssuer(w.issuer(c, 'declined'))).toBe('conflict');
    expect(await state()).toEqual([400, 'settled', 'conflict']);
    expect(w.settlement.status().retryPending).toBe(0);
  });
  it('one that fails only after its wait was over is kept too, and is not tried beside the running one', async () => {
    const w = k2World({ settlement: { waitMs: 20 } }); const mandateId = await w.addMandate();
    const c = await w.checkout({ mandateId }); await w.verification.ingest(c.requestId);
    let fail; const real = w.db.update; w.db.update = () => new Promise((_, r) => { fail = () => r(Object.assign(new Error('x'), { code: 'ECONNRESET' })); });
    expect(await w.settlement.onIssuer(w.issuer(c, 'declined'))).toBe('failed');
    expect(w.settlement.status().retryPending).toBe(0);
    await w.settlement.retry(); await w.settlement.sweep();
    fail(); w.db.update = real;
    await vi.waitFor(() => expect(w.settlement.status().retryPending).toBe(1));
    await w.settlement.retry();
    expect((await w.stores.mandates.get(mandateId)).spentCents).toBe(0);
  });
  it('keeps 500 checkouts; the oldest is dropped and counted', async () => {
    const w = k2World({ slow: false }); breakable(w, 'getById', 'kya_verifications');
    const ids = Array.from({ length: 501 }, () => newRequestId());
    for (const id of ids) await w.settlement.onIssuer(w.issuer({ checkoutId: checkoutIdFor(id) }, 'declined'));
    expect(w.settlement.status()).toMatchObject({ retryPending: 500, retryDropped: 1 });
    expect(w.settlement.kept.has(ids[0])).toBe(false);
  });
  it('a failure is logged again after a success in between', async () => {
    const { w, c } = await verified(); const broken = breakable(w, 'getById', 'kya_verifications');
    for (let i = 0; i < 2; i++) { broken.on = true; await w.settlement.onIssuer(w.issuer(c, 'approved')); await w.settlement.onIssuer(w.issuer(c, 'approved')); broken.on = false; await w.settlement.retry(); }
    expect(w.logs).toEqual(Array(2).fill('[kya] settlement failed: code=ECONNREFUSED'));
  });
  it('the sweep records the state the mandate already has, and never moves money', async () => {
    for (const [decision, spent, state_] of [['approved', 400, 'settled'], ['declined', 0, 'released']]) {
      const { w, mandateId, c, state } = await verified(); const held = await w.checkout({ mandateId, amountCents: 50 }); await w.verification.ingest(held.requestId);
      await w.settlement.onIssuer(w.issuer(c, decision));
      await w.stores.verifications.update({ ...(await w.verification.byRequest(c.requestId)), outcome: null, outcomeAt: null });   // as after a crash between the two writes
      const settle = vi.spyOn(w.mandates, 'settle'); const mandate = await w.stores.mandates.get(mandateId);
      await w.settlement.sweep(); await w.settlement.sweep();
      expect(await state()).toEqual([spent + 50, state_, state_]);
      expect((await w.verification.byRequest(held.requestId)).outcome).toBeNull();
      expect(await w.stores.mandates.get(mandateId)).toEqual(mandate);
      expect(settle).not.toHaveBeenCalled();
      expect(w.settlement.status()).toMatchObject({ reconciled: 1 });
    }
  });
  it('the sweep does not take the state of another request\'s reservation, nor overwrite an outcome written since it read the rows', async () => {
    const { w, mandateId, c } = await verified(); const other = await w.checkout({ mandateId, amountCents: 50 }); await w.verification.ingest(other.requestId);
    await w.settlement.onIssuer(w.issuer(c, 'approved'));
    const foreign = { ...(await w.verification.byRequest(other.requestId)), reservationId: c.row.reservationId };
    await w.stores.verifications.update(foreign); await w.settlement.sweep();
    expect((await w.verification.byRequest(other.requestId)).outcome).toBeNull();
    const stale = { ...(await w.verification.byRequest(c.requestId)), outcome: null };
    await w.settlement.onIssuer(w.issuer(c, 'declined'));
    w.stores.verifications.listSince = async () => ({ rows: [stale] }); await w.settlement.sweep();
    expect((await w.verification.byRequest(c.requestId)).outcome).toBe('conflict');
    expect(w.settlement.status().reconciled).toBe(0);
  });
  it('the sweep leaves duplicates alone and never throws', async () => {
    const { w, mandateId, c } = await verified({ checkout: { ref: 'same_ref_1' } });
    const again = await w.checkout({ mandateId, amountCents: 400, ref: 'same_ref_1' }); await w.verification.ingest(again.requestId);
    await w.settlement.onIssuer(w.issuer(c, 'approved')); await w.settlement.sweep();
    expect((await w.verification.byRequest(again.requestId)).outcome).toBeNull();
    w.db.query = async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); };
    await w.settlement.sweep();
    expect(w.settlement.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNREFUSED' });
  });
  it('the sweep needs nothing newer than Node 20 (CI)', async () => {
    const { w, c } = await verified(); await w.settlement.onIssuer(w.issuer(c, 'approved'));
    await w.stores.verifications.update({ ...(await w.verification.byRequest(c.requestId)), outcome: null });
    const native = Map.groupBy; delete Map.groupBy;
    try { await w.settlement.sweep(); } finally { if (native) Object.defineProperty(Map, 'groupBy', { value: native, configurable: true, writable: true }); }
    expect(w.settlement.status()).toMatchObject({ reconciled: 1, failed: 0 });
  });
  it.each([['the update of the row', 'update', 'kya_verifications', 'verificationId'], ['the read of its mandate', 'getById', 'kya_mandates', 'mandateId']])('%s always fails: the rows behind it are completed, each failure is counted', async (_name, method, table, key) => {
    const w = k2World(); const all = [];
    for (const name of ['one', 'two', 'three']) {
      const mandateId = await w.addMandate({ name }); const c = await w.checkout({ mandateId }); await w.verification.ingest(c.requestId);
      await w.settlement.onIssuer(w.issuer(c, 'approved')); await w.stores.verifications.update({ ...(await w.verification.byRequest(c.requestId)), outcome: null }); all.push(c);
    }
    const bad = all.at(-1); const badId = (await w.verification.byRequest(bad.requestId))[key];   // the newest row comes first
    const real = w.db[method]; let hits = 0;
    w.db[method] = async (t, pk, id, ...a) => { if (t === table && id === badId) { hits++; throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); } return real(t, pk, id, ...a); };
    await w.settlement.sweep();
    expect(w.settlement.status()).toMatchObject({ reconciled: 2, failed: 1, lastFailureCode: 'ECONNRESET' });
    await w.settlement.sweep();
    expect(hits).toBe(2);   // tried again
    expect(w.settlement.status()).toMatchObject({ reconciled: 2, failed: 2 });
  });
  it('a row that failed slowly is tried after the others in the next pass', async () => {
    const w = k2World(); const all = [];
    for (const name of ['one', 'two']) {
      const mandateId = await w.addMandate({ name }); const c = await w.checkout({ mandateId }); await w.verification.ingest(c.requestId);
      await w.settlement.onIssuer(w.issuer(c, 'approved')); await w.stores.verifications.update({ ...(await w.verification.byRequest(c.requestId)), outcome: null }); all.push(c);
    }
    const slow = (await w.verification.byRequest(all[1].requestId)).mandateId; const real = w.db.getById;
    w.db.getById = async (t, pk, id) => { if (t === 'kya_mandates' && id === slow) { w.advance(5000); throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); } return real(t, pk, id); };
    await w.settlement.sweep(); expect(w.settlement.status().reconciled).toBe(0);   // the pass was used up
    await w.settlement.sweep(); expect(w.settlement.status().reconciled).toBe(1);
  });
  it('a sweep that could not see all rows says so', async () => {
    const { w } = await verified(); const real = w.stores.verifications.listSince.bind(w.stores.verifications);
    await w.settlement.sweep(); expect(w.settlement.status().sweepTruncated).toBe(0);
    w.stores.verifications.listSince = async (...a) => ({ ...(await real(...a)), truncated: true });
    await w.settlement.sweep(); expect(w.settlement.status().sweepTruncated).toBe(1);
  });
});
