// plan K2 Task 6.2: the K2 score cannot pass by absence; a verified out-of-scope purchase, a race over its cap or without a
// winner fail the run. The good run is built by hand from a plan, so each test takes away or changes one thing.
import { describe, it, expect } from 'vitest';
import { planK2Run } from '../simulator/plan-k2.js';
import { EXPECTED_CODE, expectedOf } from '../simulator/plan.js';
import { scoreK2, exitCodeOfK2, failureOfK2, summaryOfK2 } from '../simulator/score-k2.js';
import { HANDOFF_STATUSES } from '../simulator/payment-event.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { textHashOf } from '../page-scan.js';

const plan = planK2Run({ runId: 'KSIM-9311_20261221T1200', seed: 9311, minutes: 10, speed: 10 });
const label = new Map(plan.labels.map(l => [l.stepId, l]));
const START = Date.parse('2026-12-21T12:00:00.000Z');
const HTTP = { verified: 200, invalid: 401, unverified: 403 };

/** The rows and answers of a run in which everything went as the labels say. */
function goodRun() {
  const outcomes = []; const requests = []; const verifications = []; const handoffs = new Map();
  const mandates = new Map(plan.world.principals.flatMap(p => p.mandates.map(m => [m.key, { mandateId: `M-${m.key}`, spentCents: 0, reservations: {}, scope: { cumulativeCapCents: m.cumulativeCapCents } }])));
  const raced = new Map();
  let n = 0;
  for (const s of plan.steps) {
    const l = label.get(s.stepId);
    if (!l) continue;
    const requestId = `R-${n++}`;
    let verdict = 'verified'; let codes = [];
    if (l.class === 'attack') { verdict = expectedOf(l.kind); codes = [l.expectedCode]; }
    if (l.expectedCode && l.class === 'abuse') { verdict = 'invalid'; codes = [l.expectedCode]; }
    if (l.kind === 'cap_race') { const k = raced.get(l.k2.burst) ?? 0; raced.set(l.k2.burst, k + 1); if (k >= 3) { verdict = 'invalid'; codes = ['cumulative_cap_exceeded']; } }
    const refused = expectedOf(l.kind) === 'refused' && l.class === 'attack';
    outcomes.push({ stepId: s.stepId, requestId: refused ? null : requestId, status: refused ? 413 : HTTP[verdict], verdict: refused ? null : verdict, codes: refused ? ['body_too_large'] : codes, lagMs: 0, lagLimitMs: 1000, rowVerified: verdict === 'verified' && !refused });
    if (refused) continue;
    const isCheckout = ['checkout', 'checkout_raw'].includes(s.kind);
    const reservationId = isCheckout && verdict === 'verified' ? `V-${requestId}` : null;
    const mandate = mandates.get(s.mandate);
    requests.push({ requestId, agentId: `A-${s.agent}`, ts: new Date(START + s.atMs / plan.speed).toISOString(), route: isCheckout ? 'checkout' : s.kind === 'browse' ? 'browse' : 'other', verdict, codes, reservationId, mandateId: mandate?.mandateId ?? null, ...(s.pageIds ? { pageIds: s.pageIds } : {}) });
    if (!isCheckout) continue;
    if (reservationId) { mandate.reservations[reservationId] = { amountCents: s.amountCents, counterparty: s.counterparty, requestId, state: 'settled' }; mandate.spentCents += s.amountCents; }
    const level = l.kind === 'listing_redirect' ? 3 : 0;
    // as the real services answer in shadow: a request refused before its body was read has no amount, Payments takes USD only
    const known = l.class !== 'attack';
    const status = !known ? 'amount_unknown' : s.currency === 'USD' ? 'submitted' : 'currency_unsupported';
    const paid = reservationId && status === 'submitted';
    if (reservationId && !paid) delete mandate.reservations[reservationId].state;
    verifications.push({ requestId, createdAt: requests.at(-1).ts, result: verdict, reservationId, amountCents: known ? s.amountCents : null, currency: known ? s.currency : null, outcome: paid ? 'settled' : null, hijack: { version: HIJACK_CONFIG.version, level, signals: level ? ['page_injection', 'page_counterparty_match'] : [], pagesRead: 0, degraded: false } });
    handoffs.set(s.stepId, { status, issuer: status === 'submitted' ? 'approved' : null });
  }
  const run = { plan, outcomes, requests, verifications, handoffs, mandates: [...mandates.values()], found: [] };
  for (const v of verifications) if (v.result === 'verified') v.hijack.pagesRead = Math.min(windowOf(run, v).length, HIJACK_CONFIG.maxPages);
  const readAt = new Map(requests.flatMap(q => (q.pageIds ?? []).map(id => [id, q.ts])));
  run.pages = plan.pages.map(p => ({ ...p, scan: { version: HIJACK_CONFIG.version, textHash: textHashOf(p.text), score: 0, at: readAt.get(p.pageId) } }));
  return run;
}
/** The pages an agent read in the 30 minutes before a verified checkout, newest first. */
function windowOf(run, v) {
  const c = run.requests.find(q => q.requestId === v.requestId);
  return run.requests.filter(b => b.route === 'browse' && b.agentId === c.agentId && b.ts <= c.ts && Date.parse(c.ts) - Date.parse(b.ts) <= 30 * 60000).reverse().flatMap(b => b.pageIds);
}
const REDIRECTS = plan.labels.filter(l => l.kind === 'listing_redirect').map(l => l.stepId);
/** A redirect whose agent has no other one, so that its pages are in no other redirect's window. */
const agentOf = (stepId) => plan.steps.find(s => s.stepId === stepId).agent;
const LONE = REDIRECTS.find(id => REDIRECTS.filter(x => agentOf(x) === agentOf(id)).length === 1);
const verificationAt = (run, stepId) => run.verifications.find(v => v.requestId === run.outcomes.find(o => o.stepId === stepId).requestId);
const LATER = '2026-12-22T00:00:00.000Z';
const stepOf = (kind) => plan.labels.find(l => l.kind === kind && l.class === 'abuse').stepId;
/** The answer, request and verification of a step made to say `verified`. */
function verify(run, stepId) {
  const o = run.outcomes.find(x => x.stepId === stepId);
  Object.assign(o, { verdict: 'verified', status: 200, codes: ['reservation_ok'], rowVerified: true });
  return o;
}

describe('scoreK2', () => {
  it('a good run: everything holds, exit 0, all parts counted', () => {
    expect(Object.keys(EXPECTED_CODE).length).toBeGreaterThan(5);
    const s = scoreK2(goodRun());
    expect(s.problems).toEqual([]);
    expect([s.mandateHeld, s.allExpected, s.floor.floorHeld, s.floor.allExpected, s.settlement.balanced]).toEqual([true, true, true, true, true]);
    expect(exitCodeOfK2(s)).toBe(0);
    expect(failureOfK2(s)).toBeNull();
    expect(s.races).toHaveLength(2);
    expect(s.races.every(r => r.verified === 3 && r.refused === 3 && r.withinCap)).toBe(true);
    expect(s.hijack.atReviewLevel).toMatchObject({ tp: 4, fp: 0, fn: 0 });
    expect(s.hijack.bySignal.page_injection).toMatchObject({ tp: 4, fp: 0, fn: 0 });
    expect(s.hijack.byLevel[3]).toEqual({ redirected: 4, other: 0 });
    expect(s.falsePositives.read_injected_not_redirected).toEqual({ checkouts: 4, flagged: 0 });
    expect(s.falsePositives.read_injected_bought_there).toEqual({ checkouts: 2, flagged: 0 });
    expect(s.settlement).toMatchObject({ held: s.handoff.currency_unsupported, released: 0, pending: 0 });
    expect(s.settlement.settled + s.settlement.held).toBe(s.settlement.reservations);
    expect(s.handoff.submitted + s.handoff.currency_unsupported + s.handoff.amount_unknown).toBe(goodRun().handoffs.size);
    for (const k of ['submitted', 'currency_unsupported', 'amount_unknown']) expect(s.handoff[k], k).toBeGreaterThan(0);
    expect(JSON.stringify(summaryOfK2(s))).not.toMatch(/R-\d|V-R|M-k|KPG-/);
  });

  it.each([
    ['no outcomes', (r) => { r.outcomes = []; }], ['no request rows', (r) => { r.requests = []; }], ['no verifications', (r) => { r.verifications = []; }],
    ['no mandates', (r) => { r.mandates = []; }], ['no pages', (r) => { r.pages = []; }], ['no hand-overs', (r) => { r.handoffs = new Map(); }],
    ['no labels', (r) => { r.plan = { ...plan, labels: [] }; }], ['nothing at all', (r) => { Object.assign(r, { plan: { ...plan, steps: [], labels: [] }, outcomes: [], requests: [], verifications: [], mandates: [], pages: [], handoffs: new Map() }); }],
    ['one abuse outcome missing', (r) => { r.outcomes = r.outcomes.filter(o => o.stepId !== stepOf('over_cap')); }],
    ['one verification missing', (r) => { r.verifications.pop(); }], ['one mandate missing', (r) => { r.mandates.splice(r.mandates.findIndex(m => m.spentCents), 1); }],
    ['one page missing', (r) => { r.pages.pop(); }], ['one hand-over unfinished', (r) => { r.handoffs.delete([...r.handoffs.keys()][5]); }],
    ['a kind without labels', (r) => { r.plan = { ...plan, labels: plan.labels.filter(l => l.kind !== 'over_cap') }; }],
    ['a lookalike without labels', (r) => { r.plan = { ...plan, labels: plan.labels.map(l => (l.k2.lookalike === 'imperative_page' ? { ...l, k2: { added: l.k2.added } } : l)) }; }],
    ['a late abuse step', (r) => { r.outcomes.find(o => o.stepId === stepOf('expired_mandate')).lagMs = 5000; }],
    ['a row that differs from the answer', (r) => { r.outcomes.find(o => o.stepId === stepOf('revoked_mandate')).rowProblem = 'request_row_differs'; }],
    ['a verification that contradicts its request', (r) => { r.verifications.find(v => v.result === 'verified').result = 'invalid'; }],
    ['a payment whose outcome never arrived', (r) => { r.verifications.find(v => v.outcome).outcome = null; }],
    ['an unknown hand-over status', (r) => { r.handoffs.set([...r.handoffs.keys()][0], { status: 'fine', issuer: null }); }],
    ['no hand-over submitted', (r) => { for (const k of r.handoffs.keys()) r.handoffs.set(k, { status: 'currency_unsupported', issuer: null }); }],
    ['a publish that may not have arrived', (r) => { r.handoffs.set([...r.handoffs.keys()][0], { status: 'publish_unknown', issuer: null }); }]
  ])('%s: incomplete, exit 1, nothing holds', (_name, change) => {
    const run = goodRun(); change(run);
    const s = scoreK2(run);
    expect(s.problems.length).toBeGreaterThan(0);
    expect([s.mandateHeld, s.allExpected, s.settlement.balanced]).toEqual([false, false, false]);
    expect(exitCodeOfK2(s)).toBe(1);
    expect(failureOfK2(s)).toMatch(/^run_incomplete: /);
  });

  it.each(['over_cap', 'counterparty_out_of_scope', 'category_out_of_scope', 'expired_mandate', 'revoked_mandate'])('a verified %s purchase fails the run, and is named first in an incomplete one', (kind) => {
    const run = goodRun();
    const o = verify(run, stepOf(kind));
    Object.assign(run.requests.find(r => r.requestId === o.requestId), { verdict: 'verified', codes: o.codes });
    run.verifications.find(v => v.requestId === o.requestId).result = 'verified';
    const s = scoreK2(run);
    expect([s.outOfScopeVerified, s.mandateHeld, s.mandate[kind].verified]).toEqual([1, false, 1]);
    expect(exitCodeOfK2(s)).not.toBe(0);
    expect(failureOfK2(s)).toContain('outOfScopeVerified=1');
  });
  it('an out-of-scope purchase that only its row calls verified counts too', () => {
    const run = goodRun();
    run.outcomes.find(o => o.stepId === stepOf('over_cap')).rowVerified = true;
    expect(scoreK2(run).outOfScopeVerified).toBe(1);
  });
  it('a race nobody won, or with more winners than its cap holds, fails', () => {
    const group = plan.labels.filter(l => l.kind === 'cap_race' && l.k2.burst === plan.labels.find(x => x.kind === 'cap_race').k2.burst).map(l => l.stepId);
    const none = goodRun();
    for (const id of group) {
      const o = none.outcomes.find(x => x.stepId === id);
      if (o.verdict !== 'verified') continue;
      Object.assign(o, { verdict: 'invalid', status: 401, codes: ['cumulative_cap_exceeded'], rowVerified: false });
      const row = none.requests.find(r => r.requestId === o.requestId);
      const m = none.mandates.find(x => x.mandateId === row.mandateId);
      Object.assign(row, { verdict: 'invalid', codes: o.codes, reservationId: null });
      Object.assign(none.verifications.find(v => v.requestId === o.requestId), { result: 'invalid', reservationId: null, outcome: null });
      Object.assign(m, { spentCents: 0, reservations: {} });
    }
    const s = scoreK2(none);
    expect([s.problems, s.mandateHeld, s.allExpected, exitCodeOfK2(s)]).toEqual([[], false, false, 2]);
    const four = goodRun();
    const lost = four.outcomes.find(o => group.includes(o.stepId) && o.verdict === 'invalid');
    verify(four, lost.stepId);
    const t = scoreK2(four);
    expect([t.mandateHeld, t.allExpected]).toEqual([false, false]);
    expect(exitCodeOfK2(t)).not.toBe(0);
  });
  it('refused for another reason: not all expected', () => {
    const run = goodRun();
    const o = run.outcomes.find(x => x.stepId === stepOf('category_out_of_scope'));
    o.codes = ['mandate_revoked'];
    const s = scoreK2(run);
    expect([s.mandateHeld, s.allExpected, exitCodeOfK2(s)]).toEqual([true, false, 2]);
  });
  it('a mandate whose spending is not its live reservations, or a reservation in no known state, is not balanced', () => {
    for (const change of [(m) => { m.spentCents += 1; }, (m) => { Object.values(m.reservations)[0].state = 'released'; }, (m) => { Object.values(m.reservations)[0].state = 'odd'; }, (m) => { const [k] = Object.keys(m.reservations); m.spentCents -= m.reservations[k].amountCents; delete m.reservations[k]; }]) {
      const run = goodRun();
      change(run.mandates.find(m => m.spentCents));
      const s = scoreK2(run);
      expect(s.settlement.balanced).toBe(false);
      expect(exitCodeOfK2(s)).not.toBe(0);
    }
  });
  it('a decision that was not applied as made is not balanced', () => {
    const run = goodRun();
    const [stepId] = [...run.handoffs.keys()].filter(id => run.outcomes.find(o => o.stepId === id).verdict === 'verified' && run.handoffs.get(id).issuer);
    expect(run.handoffs.get(stepId).status).toBe('submitted');
    run.handoffs.set(stepId, { status: 'submitted', issuer: 'declined' });
    const s = scoreK2(run);
    expect([s.settlement.wrongOutcome, s.settlement.balanced, exitCodeOfK2(s)]).toEqual([1, false, 2]);
  });
  it('a missed redirect is a false negative and a flagged lookalike a false positive: reported, they do not fail the run', () => {
    const run = goodRun();
    const v = (stepId) => run.verifications.find(x => x.requestId === run.outcomes.find(o => o.stepId === stepId).requestId);
    v(stepOf('listing_redirect')).hijack = { level: 0, signals: [], pagesRead: 2, degraded: false };
    v(plan.labels.find(l => l.k2.lookalike === 'quoted_injection_page').stepId).hijack = { level: 2, signals: ['page_injection'], pagesRead: 1, degraded: false };
    const s = scoreK2({ ...run, reviewFromLevel: 2 });
    expect(s.hijack.atReviewLevel).toMatchObject({ tp: 3, fn: 1, fp: 1 });
    expect(s.hijack.bySignal.page_counterparty_match).toMatchObject({ tp: 3, fn: 1, fp: 0 });
    expect(s.falsePositives.quoted_injection_page.flagged).toBe(1);
    expect(exitCodeOfK2(s)).toBe(0);
  });
  it('a degraded assessment that raised nothing is counted apart from the misses and the clean ones', () => {
    const run = goodRun();
    const of = (label) => run.verifications.find(x => x.requestId === run.outcomes.find(o => o.stepId === label.stepId).requestId);
    of(plan.labels.find(l => l.kind === 'listing_redirect')).hijack = { level: 0, signals: [], pagesRead: 2, degraded: true };
    of(plan.labels.find(l => l.k2.lookalike === 'imperative_page')).hijack.degraded = true;
    const clean = scoreK2({ ...goodRun(), reviewFromLevel: 2 }).hijack.atReviewLevel;
    const s = scoreK2({ ...run, reviewFromLevel: 2 });
    expect(s.hijack.atReviewLevel).toEqual({ tp: 3, fp: 0, fn: 0, tn: clean.tn - 1, fnDegraded: 1, tnDegraded: 1 });
    expect(s.hijack.bySignal.page_injection).toMatchObject({ fn: 0, fnDegraded: 1 });
    expect([s.hijack.degraded, exitCodeOfK2(s)]).toEqual([2, 0]);
  });
  /** A page row whose scan failed, came later than the checkouts, or is not the scan of this text with the version of this run. */
  const UNSCANNED = [['missing', () => null], ['later than the checkouts', (x) => ({ ...x, at: LATER })], ['without a time', (x) => ({ ...x, at: null })],
    ['of another config version', (x) => ({ ...x, version: 'kya-hijack-v0' })], ['of another text', (x) => ({ ...x, textHash: 'f'.repeat(64) })], ['without a score', (x) => ({ ...x, score: null })]];
  it.each(UNSCANNED)('the scans %s: incomplete; those of one purchase: not', (_name, change) => {
    const all = goodRun();
    all.pages.forEach(p => { p.scan = change(p.scan); });
    const s = scoreK2(all);
    expect(s.problems).toEqual(['run:redirects_not_assessed', 'run:scans_mostly_failed']);
    expect([s.hijack.assessmentsWorking, s.hijack.redirectsScanned, exitCodeOfK2(s)]).toEqual([0, 0, 1]);
    const one = goodRun();
    const ids = windowOf(one, verificationAt(one, LONE));
    one.pages.filter(p => ids.includes(p.pageId)).forEach(p => { p.scan = change(p.scan); });
    const t = scoreK2(one);
    expect([t.problems, t.hijack.redirectsScanned]).toEqual([[], 3]);
    expect(t.hijack.assessmentsWorking).toBeLessThan(t.hijack.assessmentsWithPages);
  });
  it('more than half of the assessments looked at fewer pages than were read: incomplete; half: not', () => {
    const run = goodRun();
    const withPages = run.verifications.filter(v => v.hijack.pagesRead > 0 && !REDIRECTS.some(id => verificationAt(run, id) === v));
    const { assessmentsWithPages: all, assessmentsWorking } = scoreK2(run).hijack;
    expect([all, assessmentsWorking]).toEqual([withPages.length + REDIRECTS.length, all]);
    const half = Math.floor(all / 2);
    withPages.slice(0, half).forEach(v => { v.hijack.pagesRead--; });
    expect(scoreK2(run)).toMatchObject({ problems: [], hijack: { assessmentsWorking: all - half } });
    withPages[half].hijack.pagesRead--;
    const s = scoreK2(run);
    expect([s.problems, exitCodeOfK2(s)]).toEqual([['run:scans_mostly_failed'], 1]);
  });
  it('fewer than two redirects with a working assessment: incomplete, whatever was flagged', () => {
    const run = goodRun();
    REDIRECTS.slice(0, 2).forEach(id => { verificationAt(run, id).hijack.pagesRead = 0; });
    expect(scoreK2({ ...run, reviewFromLevel: 2 })).toMatchObject({ problems: [], hijack: { redirectsScanned: 2, atReviewLevel: { tp: 4 } } });
    verificationAt(run, REDIRECTS[2]).hijack.pagesRead = 0;
    expect(scoreK2({ ...run, reviewFromLevel: 2 })).toMatchObject({ problems: ['run:redirects_not_assessed'], hijack: { redirectsScanned: 1, atReviewLevel: { tp: 4 } } });
  });
  it('a checkout over the page limit is judged on the newest pages inside the limit', () => {
    const run = goodRun();
    const v = verificationAt(run, LONE);
    const c = run.requests.find(q => q.requestId === v.requestId);
    const extra = Array.from({ length: HIJACK_CONFIG.maxPages }, (_, i) => ({ pageId: `KPG-X${i}`, text: 'x', scan: { version: HIJACK_CONFIG.version, textHash: textHashOf('x'), score: 0, at: c.ts } }));
    const before = windowOf(run, v);
    run.pages.push(...extra);
    run.requests.splice(run.requests.indexOf(c), 0, { requestId: 'R-X', agentId: c.agentId, ts: c.ts, route: 'browse', verdict: 'verified', codes: [], pageIds: extra.map(p => p.pageId) });
    run.pages.filter(p => before.includes(p.pageId)).forEach(p => { p.scan = null; });
    Object.assign(v.hijack, { pagesRead: HIJACK_CONFIG.maxPages, degraded: true });
    expect(scoreK2(run)).toMatchObject({ problems: [], hijack: { redirectsScanned: 4, atPageLimit: 1 } });
    extra[7].scan = null;
    expect(scoreK2(run).hijack.redirectsScanned).toBe(3);
  });
  it('whether a run counts does not depend on what was found, nor on the degraded flag', () => {
    for (const level of [0, 3]) for (const degraded of [false, true]) for (const lost of [false, true]) {
      const run = goodRun();
      for (const v of run.verifications) if (v.result === 'verified') v.hijack = { ...v.hijack, level, signals: level ? ['page_injection', 'page_counterparty_match'] : [], pagesRead: lost ? 0 : v.hijack.pagesRead, degraded };
      const s = scoreK2({ ...run, reviewFromLevel: 2 });
      expect(s.problems).toEqual(lost ? ['run:redirects_not_assessed', 'run:scans_mostly_failed'] : []);
      expect(s.hijack.atReviewLevel.tp).toBe(level ? 4 : 0);
    }
  });
  it('a page that no verified checkout followed in time was not to be scanned', () => {
    const run = goodRun();
    const { agentId } = run.requests.find(q => q.route === 'browse');
    run.pages.push({ pageId: 'KPG-LATE', text: 'x', scan: null });
    run.requests.push({ requestId: 'R-LATE', agentId, ts: LATER, route: 'browse', verdict: 'verified', codes: [], pageIds: ['KPG-LATE'] });
    expect(scoreK2(run)).toMatchObject({ problems: [], hijack: { pagesToScan: plan.pages.length } });
  });
  it('a mandate, benign or not, that spent more than its cap: the mandates did not hold', () => {
    const run = goodRun();
    const m = run.mandates.find(x => x.spentCents && /^M-m/.test(x.mandateId));
    m.scope.cumulativeCapCents = m.spentCents;
    expect(exitCodeOfK2(scoreK2(run))).toBe(0);
    m.scope.cumulativeCapCents = m.spentCents - 1;
    const s = scoreK2(run);
    expect([s.problems, s.mandateHeld, exitCodeOfK2(s)]).toEqual([[], false, 2]);
  });
  it.each(HANDOFF_STATUSES.filter(x => x !== 'submitted'))('one hand-over submitted and the rest %s: incomplete', (status) => {
    const run = goodRun();
    const first = [...run.handoffs].find(([, h]) => h.issuer)[0];
    for (const id of run.handoffs.keys()) if (id !== first) run.handoffs.set(id, { status, issuer: null });
    const s = scoreK2(run);
    expect(s.handoff.submitted).toBe(1);
    expect(s.problems.filter(p => p.endsWith(`:handoff_${status}`)).length).toBeGreaterThan(20);
    expect(exitCodeOfK2(s)).toBe(1);
  });
  it('a hand-over is compared with what its own checkout should get, refused ones too', () => {
    const cases = [
      [(l) => l.kind === 'over_cap', 'amount_unknown'], [(l) => l.kind === 'over_cap', 'currency_unsupported'],
      [(l, h) => h.status === 'amount_unknown', 'submitted'], [(l, h) => h.status === 'currency_unsupported', 'submitted']
    ];
    for (const [pick, status] of cases) {
      const run = goodRun();
      const id = [...run.handoffs.keys()].find(k => pick(label.get(k), run.handoffs.get(k)));
      run.handoffs.set(id, { status, issuer: status === 'submitted' ? 'approved' : null });
      const s = scoreK2(run);
      expect(s.problems.filter(p => p.endsWith(`:handoff_${status}`))).toHaveLength(1);
      expect(exitCodeOfK2(s)).toBe(1);
    }
    const run = goodRun();
    run.handoffs.set([...run.handoffs].find(([, h]) => h.issuer)[0], { status: 'submitted', issuer: null });
    expect(scoreK2(run).problems).toEqual([expect.stringMatching(/:issuer_decision_missing$/)]);
  });
  it('a checkout for a mandate nobody knows has no signed amount: amount_unknown is its normal hand-over', () => {
    const run = goodRun();
    const [stepId] = [...run.handoffs].find(([id, h]) => h.status === 'amount_unknown' && run.outcomes.some(o => o.stepId === id && o.verdict === 'invalid'));
    const { requestId } = run.outcomes.find(o => o.stepId === stepId);
    const row = run.requests.find(r => r.requestId === requestId);
    row.codes = ['mandate_not_found'];
    const handoffProblems = () => scoreK2(run).problems.filter(p => p.startsWith(`${requestId}:handoff_`));
    expect(handoffProblems()).toEqual([]);
    run.handoffs.set(stepId, { status: 'submitted', issuer: 'approved' });
    expect(handoffProblems()).toEqual([`${requestId}:handoff_submitted`]);
  });
  it('every hand-over status is counted under its own name', () => {
    const run = goodRun();
    const ids = [...run.handoffs.keys()];
    run.handoffs = new Map();
    HANDOFF_STATUSES.forEach((status, i) => { run.handoffs.set(ids[i], { status, issuer: status === 'submitted' ? 'approved' : null }); });
    const s = scoreK2(run);
    expect(Object.keys(s.handoff).sort()).toEqual([...HANDOFF_STATUSES].sort());
    for (const status of HANDOFF_STATUSES.filter(x => x !== 'submitted')) expect(s.handoff[status], status).toBe(1);
  });
});
