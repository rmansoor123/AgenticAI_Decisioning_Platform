// Buyer risk B3b-1: what a person sees before a decision, and the turn-taking of several pages.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUYER_KIND, RETURN_KIND } from '../../../business/buyer-decisions.js';
import { MAX_OPEN, openReads } from '../../facts/sources.js';
import { createQueue } from '../queue.js';
import { reviewOf } from '../index.js';
import { addCase, addState, createWorld, idOfState, reading } from './helpers/world.js';

let world;
beforeEach(() => { world = createWorld(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());
const both = [['returns', RETURN_KIND], ['buyer_checks', BUYER_KIND]];
const see = (table, kind, name, over = {}) => { const id = addState(world, table, name); return reviewOf(world.db, kind, id, { ...reading(), ...over }); };
const factsIn = (view) => Object.values(view.facts).flatMap(p => p.facts);
const answers = (part) => Object.fromEntries(part.facts.map(f => [f.code, f.answer]));

describe('the view', () => {
  it('a return has its own facts and those of the buyer it names; a buyer check has those of the buyer', async () => {
    const view = await see('returns', RETURN_KIND, 'known');
    expect(answers(view.facts.return)).toMatchObject({ order_known: 'yes', order_of_buyer: 'yes', delivered: 'yes', return_photos: 'unknown' });
    expect(answers(view.facts.buyer)).toMatchObject({ orders: 'yes', orders_with_seller: 'yes' });
    expect([view.mayDecide, view.openCases, view.proposal.decision, view.withoutDecision]).toEqual(['yes', { ids: ['CASE-RET-known'], more: false }, 'INVESTIGATE', false]);
    const check = await see('buyer_checks', BUYER_KIND, 'known');
    expect([Object.keys(check.facts), answers(check.facts.buyer).orders_with_seller]).toEqual([['buyer'], 'yes']);
  });
  it('what was stated is listed; a claim that is false may mean "not said" and is not', async () => {
    expect((await see('returns', RETURN_KIND, 'known')).stated.map(s => s.code)).toEqual(['reason', 'purchaseAmount', 'refundAmount', 'refundMethod', 'returnShippingPaid', 'serialReturner']);
    expect((await see('buyer_checks', BUYER_KIND, 'known')).stated).toEqual([{ code: 'purchaseAmount', value: 80 }, { code: 'isFirstPurchase', value: false }, { code: 'chargebackHistory', value: 0 }, { code: 'disputeCount', value: 1 }]);
  });
  it('the device is nowhere, also when the model repeats it in other letters', async () => {
    const id = addState(world, 'buyer_checks', 'known');
    const row = world.get('buyer_checks', 'check_id', id);
    world.put('buyer_checks', 'check_id', id, { ...row, riskAssessment: { ...row.riskAssessment, reasoning: 'Seen fp-secret and FP-SECRET before' } });
    const view = await reviewOf(world.db, BUYER_KIND, id, reading());
    expect(JSON.stringify(view)).not.toMatch(/fp-secret/i);
    expect(view.proposal.reasoning).toBe('Seen [device, not shown] and [device, not shown] before');
  });
  it.each(both)('%s: unknown id 404; a database that hangs ends in 503', async (table, kind) => {
    await expect(reviewOf(world.db, kind, 'NOPE', reading())).rejects.toMatchObject({ status: 404 });
    world.broken.set(`read ${table}`, 'hang');
    process.env.BUYER_DB_TIMEOUT_MS = '20';
    try { await expect(reviewOf(world.db, kind, 'NOPE', reading())).rejects.toMatchObject({ status: 503 }); } finally { delete process.env.BUYER_DB_TIMEOUT_MS; }
  });
  it.each(both)('%s: failed sources never read as "no", and one that failed beside a "yes" is named', async (table, kind) => {
    for (const t of ['shipments', 'pay_checkouts']) world.facts.broken.set(t, 'fail');
    const view = await see(table, kind, 'partly');
    const facts = factsIn(view);
    expect(facts.filter(f => ['disputes', 'losses', 'account_created', 'shipped', 'delivered'].includes(f.code)).every(f => f.answer === 'unavailable')).toBe(true);
    if (table === 'returns') expect(facts.find(f => f.code === 'order_known')).toMatchObject({ answer: 'yes', unread: 'shipments' });
  });
  it.each(both)('%s: when the turn does not come or the module breaks, every fact is there and unavailable', async (table, kind) => {
    const full = factsIn(await see(table, kind, 'known')).map(f => f.code);
    for (const [over, reason] of [[{ take: async () => null }, 'busy'], [{ deps: { now: () => { throw new Error('x'); } } }, 'source_failed']]) {
      const facts = factsIn(await reviewOf(world.db, kind, idOfState(table, 'known'), { ...reading(), ...over }));
      expect(facts.map(f => f.code)).toEqual(full);
      expect(new Set(facts.map(f => `${f.answer} ${f.reason}`))).toEqual(new Set([`unavailable ${reason}`]));
    }
  });
  it.each(both)('%s: running, stuck, past, decided, and a status without name and reason', async (table, kind) => {
    const read = async (name) => { const v = await see(table, kind, name); return [v.mayDecide, v.stuck, v.withoutDecision, v.decisions.length, v.caseMissing]; };
    expect(await read('running')).toEqual(['running', false, false, 0, false]);
    expect(await read('stuck')).toEqual(['yes', true, false, 0, false]);
    expect(await read('approved')).toEqual(['yes', false, false, 0, false]);
    expect(await read('decided')).toEqual(['yes', false, false, 1, false]);
    expect(await read('nostated')).toEqual(['yes', false, true, 0, false]);
    expect(await read('casemissing')).toEqual(['yes', false, false, 0, true]);
  });
  it('a received or refunded return is past the decision', async () => {
    for (const status of ['RECEIVED', 'REFUNDED']) {
      world.put('returns', 'return_id', 'R', { status });
      expect((await reviewOf(world.db, RETURN_KIND, 'R', reading())).mayDecide).toBe('past');
    }
  });
  it('a status changed after the last decision is said to be without a decision', async () => {
    const id = addState(world, 'returns', 'decided');
    world.put('returns', 'return_id', id, { ...world.get('returns', 'return_id', id), status: 'APPROVED' });
    expect((await reviewOf(world.db, RETURN_KIND, id, reading())).withoutDecision).toBe(true);
  });
  it('cases that cannot be read are null, not none; resolved cases and those of other checkpoints are left out', async () => {
    const id = addState(world, 'returns', 'known');
    addCase(world, 'returns', id, { caseId: 'CASE-2', status: 'RESOLVED' }); addCase(world, 'returns', id, { caseId: 'CASE-3', checkpoint: 'OTHER' }); addCase(world, 'returns', id, { caseId: 'CASE-4', status: 'IN_REVIEW' });
    expect((await reviewOf(world.db, RETURN_KIND, id, reading())).openCases).toEqual({ ids: ['CASE-RET-known', 'CASE-4'], more: false });
    world.broken.set('read cases', 'fail');
    expect((await reviewOf(world.db, RETURN_KIND, id, reading())).openCases).toBeNull();
  });
});

describe('several pages at once', () => {
  it('twenty pages end without "busy", and never read more side by side than one', async () => {
    const id = addState(world, 'returns', 'known');
    let most = 0;
    const query = world.db.query;
    world.db.query = async (...a) => { most = Math.max(most, openReads()); await new Promise(r => setTimeout(r, 1)); return query(...a); };
    const views = await Promise.all(Array.from({ length: 20 }, () => reviewOf(world.db, RETURN_KIND, id, reading({ timeoutMs: 2000 }))));
    expect(views.flatMap(factsIn).filter(f => f.reason === 'busy')).toEqual([]);
    expect(most).toBeLessThanOrEqual(5);
    expect(MAX_OPEN).toBe(10);
  });
  const until = async (test) => { for (let i = 0; i < 200 && !test(); i++) await new Promise(r => setTimeout(r, 5)); };
  it('one after the other in order; an error frees the turn', async () => {
    const take = createQueue({ free: () => true });
    const seen = [];
    const job = (n, fails) => take(async () => { seen.push(`in ${n}`); await new Promise(r => setTimeout(r, 5)); seen.push(`out ${n}`); if (fails) throw new Error('x'); return n; });
    expect((await Promise.allSettled([job(1), job(2, true), job(3)])).map(r => r.value ?? r.reason.message)).toEqual([1, 'x', 3]);
    expect(seen).toEqual(['in 1', 'out 1', 'in 2', 'out 2', 'in 3', 'out 3']);
  });
  it('who is too many gets null at once, who waits too long gets null and lets nobody jump the queue', async () => {
    const take = createQueue({ waitingMax: 1, waitMs: 60, free: () => true });
    let end; let started = false;
    const first = take(() => { started = true; return new Promise((r) => { end = r; }); });
    await until(() => started);
    const work = vi.fn(async () => 'read');
    const second = take(work);
    expect(await Promise.race([take(work), new Promise(r => setTimeout(() => r('still waiting'), 20))])).toBeNull();
    expect(await second).toBeNull();
    const third = take(work);
    await new Promise(r => setTimeout(r, 10));
    expect(work).not.toHaveBeenCalled();
    end('first');
    expect([await first, await third]).toEqual(['first', 'read']);
  });
  it('a turn waits until given up queries have ended, and not for ever', async () => {
    let isFree = false;
    const take = createQueue({ waitMs: 60, free: () => isFree });
    expect(await take(async () => 1)).toBeNull();
    const waiting = take(async () => 2);
    isFree = true;
    expect(await waiting).toBe(2);
  });
});
