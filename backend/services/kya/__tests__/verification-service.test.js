// plan K2 Task 4: one verification per checkout. The row is the commit marker: it is written last, and nothing that fails before
// it leaves one. Real stores, reserve(), hijack detector, executor and risk events; memory db.
import { describe, it, expect, vi } from 'vitest';
import { k2World, NOW, RUN, OPERATOR, AGENT, MERCHANT, code } from './helpers/k2-world.js';
import { verificationIdFor, checkoutIdFor, newRequestId, pageIdFor } from '../ids.js';
import { KYA_POLICY_IDS as P } from '../policies/kya-pack.js';
import { SWEEP_MAX, SWEEP_WINDOW_MS, SWEEP_MIN_AGE_MS } from '../verification-service.js';

const never = () => new Promise(() => {});
const TABLES = ['kya_verifications', 'kya_actions', 'risk_events'];
/** The order of the writes to the K2 tables. */
const writes = (w) => w.db.calls.filter(c => ['insert', 'update'].includes(c.op) && TABLES.includes(c.table)).map(c => c.table);
/** Makes one method fail (or do `impl`) for a table until undone. */
function breakDb(w, method, table, impl = async () => { throw code('ECONNREFUSED'); }) {
  const real = w.db[method];
  w.db[method] = (...a) => (a[0] === table ? impl(...a) : real(...a));
  return () => { w.db[method] = real; };
}

describe('one checkout, one row', () => {
  it('a verified checkout: every field, from the stored rows', async () => {
    const w = k2World(); const mandateId = await w.addMandate();
    const c = await w.checkout({ mandateId, amountCents: 250 });
    const r = await w.verification.ingest(c.requestId, { event: c.event });
    expect(r.status).toBe('written');
    expect(w.rows('kya_verifications')).toEqual([r.verification]);
    expect(r.verification).toEqual({
      verificationId: verificationIdFor(c.requestId), version: 'kya-verify-v1', requestId: c.requestId, checkoutId: checkoutIdFor(c.requestId), ts: c.row.ts, result: 'verified', codes: ['reservation_ok'],
      mandateCheck: 'in_scope', headroom: 0.75, operatorStanding: 'active', operatorId: OPERATOR, agentId: AGENT, keyRef: c.row.keyRef, mandateId, reservationId: c.row.reservationId, amountCents: 250, currency: 'USD',
      hijack: { version: 'kya-hijack-v1', level: 0, signals: [], pagesRead: 0, pagesFlagged: 0, maxScore: 0, layers: [], degraded: false, judged: false },
      decision: 'submit', outcome: null, outcomeAt: null, createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), runId: RUN, simulated: true
    });
    expect(await w.verification.byRequest(c.requestId)).toEqual(r.verification);
    expect(await w.verification.byCheckout(c.checkoutId)).toEqual(r.verification);
    expect(await w.verification.byCheckout('CHK-ABC-000001')).toBeNull();
    expect(JSON.stringify([r, w.logs, w.rows('risk_events')])).not.toMatch(/SECRET/);
  });
  it('the row wins over the event: a verdict or amount of an event that disagrees with it is not used', async () => {
    const w = k2World(); const mandateId = await w.addMandate({ per: 100 });
    const c = await w.checkout({ mandateId, amountCents: 101 });
    const lie = { ...c.event, verdict: 'verified', codes: ['reservation_ok'], amountCents: 5 };
    expect((await w.verification.ingest(c.requestId, { event: lie })).verification).toMatchObject({ result: 'invalid', codes: ['over_per_purchase_cap'], mandateCheck: 'out_of_scope', headroom: null, amountCents: null, currency: null });
  });
  it('the amount: of the reservation, else of the event, else null', async () => {
    const w = k2World(); const mandateId = await w.addMandate({ per: 100 });
    const amount = async (c, opts) => { const { verification: v } = await w.verification.ingest(c.requestId, opts); return [v.amountCents, v.currency]; };
    const ok = await w.checkout({ mandateId, amountCents: 70 });
    expect(await amount(ok, { event: { ...ok.event, amountCents: 1 } })).toEqual([70, 'USD']);
    const over = await w.checkout({ mandateId, amountCents: 101 });
    expect(await amount(over, { event: over.event })).toEqual([101, 'USD']);
    expect(await amount(await w.checkout({ mandateId, amountCents: 101 }))).toEqual([null, null]);
    const other = await w.checkout({ mandateId, amountCents: 101 });
    expect(await amount(other, { event: over.event })).toEqual([null, null]);   // another request's event
  });
  it('a repeated purchase is a duplicate of its reservation and is not submitted again', async () => {
    const w = k2World(); const mandateId = await w.addMandate();
    const first = await w.checkout({ mandateId, ref: 'same_ref_1' }); const again = await w.checkout({ mandateId, ref: 'same_ref_1' });
    expect((await w.verification.ingest(first.requestId)).verification.decision).toBe('submit');
    expect((await w.verification.ingest(again.requestId)).verification).toMatchObject({ result: 'verified', decision: 'duplicate', reservationId: first.row.reservationId });
  });
  it('nothing is made for an unknown request or another route; an id that is no request id is refused', async () => {
    const w = k2World(); const requestId = newRequestId();
    expect(await w.verification.ingest(requestId, { event: { requestId, verdict: 'verified', route: 'checkout', amountCents: 5 } })).toEqual({ status: 'row_missing', verification: null });
    await w.stores.requests.put({ requestId, ts: new Date(NOW).toISOString(), route: 'whoami', verdict: 'verified', codes: [], runId: null, simulated: false });
    expect(await w.verification.ingest(requestId)).toEqual({ status: 'not_checkout', verification: null });
    await expect(w.verification.ingest('CHK-1')).rejects.toMatchObject({ code: 'id_seed_invalid' });
    expect(w.rows('kya_verifications')).toEqual([]);
  });
  it('a verified request whose reservation cannot be found gets no row', async () => {
    const w = k2World(); const mandateId = await w.addMandate();
    const c = await w.checkout({ mandateId });
    await w.stores.mandates.delete(mandateId);
    await expect(w.verification.ingest(c.requestId)).rejects.toMatchObject({ code: 'reservation_missing' });
    expect(w.rows('kya_verifications')).toEqual([]);
  });
});

describe('the commit order', () => {
  it('actions, then the row, then the risk event', async () => {
    const w = k2World(); const mandateId = await w.addMandate({ per: 100 });
    const c = await w.checkout({ mandateId, amountCents: 101 });
    await w.verification.ingest(c.requestId);
    expect(writes(w)).toEqual(['kya_actions', 'kya_verifications', 'risk_events']);
  });
  it.each([
    ['the action write', 'insert', 'kya_actions'], ['the row write', 'insert', 'kya_verifications'], ['the count of earlier failures', 'query', 'kya_verifications'],
    ['the read of the operator', 'getById', 'kya_operators'], ['the read of the actions', 'getById', 'kya_actions'], ['the read of the log', 'getById', 'kya_requests']
  ])('%s fails: no row; a retry completes it once', async (_name, method, table) => {
    const w = k2World(); const mandateId = await w.addMandate({ per: 100 });
    const c = await w.checkout({ mandateId, amountCents: 101 });
    const repair = breakDb(w, method, table);
    await expect(w.verification.ingest(c.requestId)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(w.rows('kya_verifications')).toEqual([]); expect(w.rows('risk_events')).toEqual([]);
    expect(w.verification.status()).toMatchObject({ failed: 1, written: 0, lastFailureCode: 'ECONNREFUSED' });
    repair();
    expect((await w.verification.ingest(c.requestId)).status).toBe('written');
    expect([w.rows('kya_verifications').length, w.rows('kya_actions').map(a => a.policyId), w.rows('risk_events').length]).toEqual([1, [P.REFUSE], 1]);
    expect(w.logs.join()).not.toContain('SECRET');
  });
  it('the same event twice, at once and later, and the sweep: one row and one action per policy', async () => {
    const w = k2World(); const mandateId = await w.addMandate({ per: 100 });
    const c = await w.checkout({ mandateId, amountCents: 101 });
    w.advance(SWEEP_MIN_AGE_MS);
    await Promise.all([w.verification.ingest(c.requestId, { event: c.event }), w.verification.ingest(c.requestId, { event: c.event }), w.verification.sweep()]);
    expect((await w.verification.ingest(c.requestId, { event: c.event })).status).toBe('exists');
    expect(writes(w)).toEqual(['kya_actions', 'kya_verifications', 'risk_events']);
    expect(w.verification.status()).toMatchObject({ written: 1, failed: 0 });
  });
  it('a write that hangs: the caller is let go, the request is not tried beside it, and the row counts once it lands', async () => {
    const w = k2World({ service: { timeoutMs: 20 } }); const mandateId = await w.addMandate();
    const c = await w.checkout({ mandateId });
    let land; const real = w.db.insert;
    const repair = breakDb(w, 'insert', 'kya_verifications', (...a) => new Promise((r) => { land = () => r(real(...a)); }));
    await expect(w.verification.ingest(c.requestId)).rejects.toMatchObject({ code: 'verification_timeout' });
    repair();
    await expect(w.verification.ingest(c.requestId)).rejects.toMatchObject({ code: 'verification_pending' });
    expect(w.verification.status().pending).toBe(1);
    land();
    await vi.waitFor(async () => expect((await w.verification.ingest(c.requestId)).status).toBe('exists'));
    expect(w.verification.status()).toMatchObject({ pending: 0, written: 1 });
  });
  it('an action write that never settles shows in the status, and the checkout stays without a row', async () => {
    const w = k2World(); const mandateId = await w.addMandate({ per: 100 });
    w.executor.timeoutMs = 10;
    const c = await w.checkout({ mandateId, amountCents: 101 });
    breakDb(w, 'insert', 'kya_actions', never);
    await expect(w.verification.ingest(c.requestId)).rejects.toMatchObject({ code: 'decide_timeout' });
    await expect(w.verification.ingest(c.requestId)).rejects.toMatchObject({ code: 'action_write_pending' });
    expect(w.verification.status()).toMatchObject({ actionWritePending: 1, lastFailureCode: 'action_write_pending' });
    expect(w.rows('kya_verifications')).toEqual([]);
  });
});

describe('policies', () => {
  it('in block mode a refused checkout is not submitted', async () => {
    const w = k2World({ mode: 'block' }); const mandateId = await w.addMandate({ per: 100 });
    const c = await w.checkout({ mandateId, amountCents: 101 });
    expect((await w.verification.ingest(c.requestId)).verification.decision).toBe('refuse');
  });
  it('without a safety runtime the checkout is still verified, its actions fall back to shadow', async () => {
    const w = k2World({ registry: null }); const mandateId = await w.addMandate({ per: 100 });
    const c = await w.checkout({ mandateId, amountCents: 101 });
    expect((await w.verification.ingest(c.requestId)).verification.decision).toBe('submit');
    expect(w.rows('kya_actions')).toMatchObject([{ outcome: 'would_have', fallback: 'registry_unavailable' }]);
  });
  it('the fifth failure of an operator recommends a restriction, once', async () => {
    const w = k2World(); const mandateId = await w.addMandate({ per: 100 });
    for (let i = 0; i < 7; i++) await w.verification.ingest((await w.checkout({ mandateId, amountCents: 101 })).requestId);
    expect(w.rows('kya_actions').filter(a => a.policyId === P.RESTRICT)).toMatchObject([{ subjectId: OPERATOR, outcome: 'would_have' }]);
    expect((await w.stores.operators.get(OPERATOR)).status).toBe('active');
  });
});

describe('risk events and observers', () => {
  const PAGE = pageIdFor('p');
  it('one per kind, idempotent, with ids and codes only', async () => {
    const scan = async () => ({ score: 0.9, flagged: true, layers: ['rules'], degraded: false, judged: false });
    const w = k2World({ scan }); const mandateId = await w.addMandate({ per: 100 });
    await w.stores.pages.put({ pageId: PAGE, counterparty: MERCHANT, text: 'x', runId: RUN, simulated: true });
    await w.stores.requests.put({ requestId: newRequestId(), ts: new Date(NOW - 1000).toISOString(), route: 'browse', verdict: 'verified', codes: ['browse_recorded'], agentId: AGENT, pageIds: [PAGE], runId: RUN, simulated: true });
    const hijacked = await w.checkout({ mandateId });
    const over = await w.checkout({ mandateId, amountCents: 101 });
    const forged = await w.checkout({ mandateId, amountCents: 101, row: { codes: ['signature_invalid'], operatorId: null, agentId: null } });
    const plain = await w.checkout({ mandateId });
    await w.stores.requests.update({ ...plain.row, ts: new Date(NOW - 2000).toISOString() });
    for (const c of [hijacked, over, forged, plain]) await w.verification.ingest(c.requestId);
    const events = w.rows('risk_events');
    expect(events.map(e => e.eventType)).toEqual(['HIJACK_SUSPECTED', 'MANDATE_VIOLATION', 'AGENT_INVALID']);
    expect(events[1]).toEqual({
      eventId: expect.stringMatching(/^RE-KYA-[A-P]{16}$/), domain: 'kya', eventType: 'MANDATE_VIOLATION', riskScore: null,
      metadata: { verificationId: verificationIdFor(over.requestId), codes: ['over_per_purchase_cap'], version: 'kya-verify-v1' }, createdAt: over.row.ts, runId: RUN, simulated: true
    });
    expect(events[0].metadata).toEqual({ verificationId: verificationIdFor(hijacked.requestId), codes: ['page_injection', 'page_counterparty_match'], version: 'kya-hijack-v1' });
    expect(JSON.stringify(events)).not.toMatch(/SECRET|KAG-|KOP-|CHK-|KMD-|KRQ-|KPG-/);
  });
  it('at most 500 an hour; a failure is counted and the verification stands', async () => {
    const { createKyaRiskEvents, RISK_EVENTS_MAX_PER_HOUR } = await import('../risk-events.js');
    const w = k2World(); let now = NOW;
    const events = createKyaRiskEvents({ getDb: w.getDb, reviewFromLevel: 2, clock: () => now });
    const v = (i) => ({ verificationId: verificationIdFor(String(i)), result: 'invalid', codes: ['replay'], hijack: { level: 0, signals: [] }, version: 'v', ts: 't', runId: RUN, simulated: true });
    expect(RISK_EVENTS_MAX_PER_HOUR).toBe(500);
    for (let i = 0; i < 500; i++) expect(await events.write(v(i))).toEqual(['written']);
    expect(await events.write(v(500))).toEqual(['capped']);
    expect(await events.write(v(1))).toEqual(['exists']);
    now += 3600e3;
    expect(await events.write(v(500))).toEqual(['written']);

    const mandateId = await w.addMandate({ per: 100 }); breakDb(w, 'insert', 'risk_events');
    const c = await w.checkout({ mandateId, amountCents: 101 });
    expect((await w.verification.ingest(c.requestId)).status).toBe('written');
    expect(w.verification.status()).toMatchObject({ riskEventsFailed: 1, failed: 0 });
  });
  it('observers get both rows once, after the commit; one that throws or hangs stops nothing', async () => {
    const seen = []; let w = null;
    const observers = [
      async () => { throw code('X'); }, () => { throw code('X'); }, never,
      async ({ verification, request }) => { seen.push([verification.verificationId, request.requestId, w.rows('kya_verifications').length, Object.isFrozen(verification), Object.isFrozen(request)]); }
    ];
    w = k2World({ observers, service: { announceTimeoutMs: 20 } }); const mandateId = await w.addMandate();
    const c = await w.checkout({ mandateId });
    expect((await w.verification.ingest(c.requestId)).status).toBe('written');
    await w.verification.ingest(c.requestId);
    expect(seen).toEqual([[verificationIdFor(c.requestId), c.requestId, 1, true, true]]);
    expect(w.verification.status().observersFailed).toBe(3);
  });
});

describe('the sweep', () => {
  it('finds a row whose event was lost or came before it; only checkouts without a verification, of the last 15 minutes', async () => {
    const w = k2World(); const mandateId = await w.addMandate({ cap: 100000 });
    const late = await w.checkout({ mandateId, store: false });
    expect((await w.verification.ingest(late.requestId, { event: late.event })).status).toBe('row_missing');
    await late.store();
    const old = await w.checkout({ mandateId, row: { ts: new Date(NOW - SWEEP_WINDOW_MS - 1).toISOString() } });
    await w.checkout({ mandateId, row: { route: 'whoami' } });
    const done = await w.checkout({ mandateId }); await w.verification.ingest(done.requestId);
    const ingest = vi.spyOn(w.verification, 'ingest');
    expect(SWEEP_MIN_AGE_MS).toBe(45000);
    w.advance(SWEEP_MIN_AGE_MS - 1); await w.verification.sweep();
    expect(ingest).not.toHaveBeenCalled();   // their events may still be on the way
    w.advance(1); await w.verification.sweep();
    expect(ingest.mock.calls.map(c => c[0])).toEqual([late.requestId]);
    expect(await w.verification.byRequest(late.requestId)).toMatchObject({ result: 'verified', amountCents: 100 });
    expect(await w.verification.byRequest(old.requestId)).toBeNull();
    expect(w.verification.status()).toMatchObject({ swept: 1, sweeps: 2 });
  });
  it('takes the oldest first, at most 100, a failing one after the others; it stops when told to', async () => {
    const w = k2World({ slow: false }); const mandateId = await w.addMandate({ cap: 100000 });
    const all = [];
    for (let i = 0; i < SWEEP_MAX + 5; i++) all.push(await w.checkout({ mandateId, row: { ts: new Date(NOW - i * 1000).toISOString() } }));
    const oldest = all.at(-1);
    await w.stores.requests.update({ ...oldest.row, reservationId: 'KRS-AAAAAAAAAAAAAAAA' });   // cannot be verified
    w.advance(SWEEP_MIN_AGE_MS);
    await w.verification.sweep();
    expect(w.rows('kya_verifications')).toHaveLength(SWEEP_MAX - 1);
    expect(await w.verification.byRequest(all[4].requestId)).toBeNull();
    const ingest = vi.spyOn(w.verification, 'ingest');
    await w.verification.sweep({ stopped: () => ingest.mock.calls.length >= 2 });
    expect(ingest.mock.calls.map(c => c[0])).toEqual([all[4].requestId, all[3].requestId].slice(0, 2).sort((a, b) => all.findIndex(c => c.requestId === b) - all.findIndex(c => c.requestId === a)));
    await w.verification.sweep();
    expect(ingest.mock.calls.at(-1)[0]).toBe(oldest.requestId);
    expect(w.rows('kya_verifications')).toHaveLength(SWEEP_MAX + 4);
  });
  it('a pass is bounded in time, and one that cannot read never throws', async () => {
    const w = k2World(); const mandateId = await w.addMandate({ cap: 100000 });
    for (let i = 0; i < 4; i++) await w.checkout({ mandateId });
    w.advance(SWEEP_MIN_AGE_MS);
    const real = w.verification.ingest.bind(w.verification);
    w.verification.ingest = async (...a) => { w.advance(6000); return real(...a); };
    await w.verification.sweep();
    expect(w.rows('kya_verifications')).toHaveLength(2);
    breakDb(w, 'query', 'kya_requests');
    await w.verification.sweep();
    expect(w.verification.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNREFUSED' });
  });
  it('writes the would-have counts to the audit log every five minutes, and at stop', async () => {
    const w = k2World(); const mandateId = await w.addMandate({ per: 100 });
    const refuse = async () => w.verification.ingest((await w.checkout({ mandateId, amountCents: 101 })).requestId);
    await w.verification.sweep(); await refuse();
    w.advance(299999); await w.verification.sweep();
    expect(w.audits).toEqual([]);
    w.advance(1); await w.verification.sweep();
    expect(w.audits.map(a => [a.type, a.summary.total])).toEqual([['kya.would_have_rollup', 1]]);
    await refuse(); w.verification.stop();
    expect(w.audits).toHaveLength(2);
  });
});

describe('pages are scanned ahead of the checkout', () => {
  it('each page once; a failing or slow scan never throws and starts no more after the budget', async () => {
    const pages = ['a', 'b', 'c'].map(p => pageIdFor(p)); const asked = [];
    const w = k2World({ scan: async (id) => { asked.push(id); w.advance(3000); if (id === pages[0]) throw code('X'); return null; } });
    await w.verification.scanPages(pages);
    expect(asked).toEqual(pages.slice(0, 2));
    await w.verification.scanPages(undefined);
  });
});
