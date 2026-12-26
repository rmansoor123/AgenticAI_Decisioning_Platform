// plan K1 Task 13: behaviour of the KYA pages' requests, loading and markup. No DOM in this repo's tests: requests run against
// a stubbed fetch, loading through the pure helpers, markup through react-dom/server (effects do not run there). The JSX is
// compiled to React.createElement here, so React is put on the global before the components are imported.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

globalThis.React = React;
const { kyaRequest, kyaAdmin, kyaAnalystAction, safetyRequest } = await import('../../../../src/components/kya/kyaApi.js');
const { startLoad, loadedState, failedState } = await import('../../../../src/components/kya/useKyaLoad.js');
const { errorText } = await import('../../../../src/components/kya/kyaFormat.js');
const { default: KyaLoadError } = await import('../../../../src/components/kya/KyaLoadError.jsx');
const { default: KyaReviewerBar } = await import('../../../../src/components/kya/KyaReviewerBar.jsx');
const { createActionRunner } = await import('../../../../src/components/kya/kyaActions.js');
const { default: KyaActionNotes } = await import('../../../../src/components/kya/KyaActionNote.jsx');
const { default: KyaPager } = await import('../../../../src/components/kya/KyaPager.jsx');
const { default: AnalystActionForm } = await import('../../../../src/components/kya/AnalystActionForm.jsx');
const { StatusGrid, VerificationGrid } = await import('../../../../src/components/kya/KyaStatusCard.jsx');
const { RequestsTable } = await import('../../../../src/components/kya/KyaRequestsCard.jsx');
const { OverviewBody } = await import('../../../../src/pages/kya/KyaOverview.jsx');
const { default: KyaOperators, OperatorFacts } = await import('../../../../src/pages/kya/KyaOperators.jsx');
const { default: KyaAgents, AgentsTable } = await import('../../../../src/pages/kya/KyaAgents.jsx');
const { default: KyaMandates, MandatesTable } = await import('../../../../src/pages/kya/KyaMandates.jsx');
const { default: KyaVerifications } = await import('../../../../src/pages/kya/KyaVerifications.jsx');
const { default: VerificationTiles } = await import('../../../../src/components/kya/VerificationTiles.jsx');
const { default: VerificationsTable } = await import('../../../../src/components/kya/VerificationsTable.jsx');
const { VerificationFacts } = await import('../../../../src/components/kya/VerificationDetail.jsx');
const { HIJACK_NOTE, SHADOW_NOTE, policyModeNote } = await import('../../../../src/components/kya/kyaFormat.js');

const html = (component, props) => renderToStaticMarkup(React.createElement(component, props));
/** The text a reader gets: tags removed. */
const text = (component, props) => html(component, props).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const ADMIN = 'admin-secret-token-value';
const REVIEWER = 'reviewer-secret-token-value';
const stubTokens = () => vi.stubGlobal('localStorage', { getItem: (k) => ({ 'ts-admin-token': ADMIN, 'ts-reviewer-token': REVIEWER })[k] ?? null, setItem: () => {} });
const answer = (status, body) => vi.fn(async () => ({ ok: status < 300, status, text: async () => JSON.stringify(body) }));
afterEach(() => vi.unstubAllGlobals());

describe('KYA requests', () => {
  it('open reads carry no token; admin reads carry only the admin token', async () => {
    stubTokens();
    const fetch = answer(200, { success: true, data: { a: 1 } });
    vi.stubGlobal('fetch', fetch);
    expect(await kyaRequest('/status')).toEqual({ a: 1 });
    await kyaAdmin('/agents?limit=200');
    const [[openUrl, open], [adminUrl, admin]] = fetch.mock.calls;
    expect([openUrl, adminUrl]).toEqual(['/api/kya/status', '/api/kya/agents?limit=200']);
    expect(JSON.stringify(open.headers)).not.toContain('secret');
    expect(admin.headers['X-Safety-Admin-Token']).toBe(ADMIN);
    expect(admin.headers['X-Safety-Reviewer-Token']).toBeUndefined();
  });
  it('an analyst action sends both tokens as headers, only the reason code in the body, nothing in the URL', async () => {
    stubTokens();
    const fetch = answer(200, { success: true, data: { status: 'revoked' } });
    vi.stubGlobal('fetch', fetch);
    await kyaAnalystAction('/keys/KKY-A/revoke', 'abuse_reports');
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('/api/kya/keys/KKY-A/revoke');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"reasonCode":"abuse_reports"}');
    expect(init.headers).toMatchObject({ 'X-Safety-Admin-Token': ADMIN, 'X-Safety-Reviewer-Token': REVIEWER });
  });
  it('each API failure becomes a sentence', async () => {
    const said = async (fetch) => { vi.stubGlobal('fetch', fetch); try { await kyaAdmin('/operators/x'); } catch (e) { return errorText(e); } return null; };
    expect(await said(answer(503, { success: false, error: 'hash_key_missing' }))).toMatch(/^KYA is off/);
    expect(await said(answer(503, { success: false, error: 'overview_unavailable' }))).toBe('temporarily unavailable, try again in 15 seconds');
    expect(await said(answer(401, { success: false, error: 'admin token required', adminRequired: true }))).toMatch(/admin token/);
    expect(await said(answer(401, { success: false, error: 'x', reviewerRequired: true }))).toMatch(/reviewer token/);
    expect(await said(answer(404, { success: false, error: 'operator_not_found' }))).toBe('Operator not found.');
    expect(await said(vi.fn(async () => { throw new Error('offline'); }))).toBe('Could not reach the server');
  });
});

describe('KYA loading', () => {
  const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  it('a superseded or unmounted load applies nothing, whether it succeeds or fails', async () => {
    const seen = [];
    const slow = deferred(); const slowFail = deferred(); const fast = deferred();
    const apply = [(d) => seen.push(['data', d]), (e) => seen.push(['error', e.message])];
    const cancelSlow = startLoad(() => slow.promise, ...apply);
    const cancelFail = startLoad(() => slowFail.promise, ...apply);
    startLoad(() => fast.promise, ...apply);
    cancelSlow(); cancelFail();
    fast.resolve('new'); slow.resolve('old'); slowFail.reject(new Error('old'));
    await new Promise(r => setTimeout(r, 0));
    expect(seen).toEqual([['data', 'new']]);
  });
  it('a failed refresh keeps the data; the next success clears the error', () => {
    const first = loadedState({ n: 1 });
    const failed = failedState(first, 'boom');
    expect(failed).toEqual({ data: { n: 1 }, error: 'boom', loading: false });
    expect(loadedState({ n: 2 })).toEqual({ data: { n: 2 }, error: null, loading: false });
  });
  it('the error note has a retry button and says when the data is stale', () => {
    expect(html(KyaLoadError, { error: null, onRetry: () => {} })).toBe('');
    expect(text(KyaLoadError, { error: 'boom', onRetry: () => {} })).toMatch(/boom.*Retry/);
    expect(text(KyaLoadError, { error: 'boom', onRetry: () => {} })).not.toMatch(/stale/);
    expect(text(KyaLoadError, { error: 'boom', stale: true, onRetry: () => {} })).toMatch(/stale/);
  });
});

describe('KYA analyst actions', () => {
  const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  const runner = () => { let records = {}; const r = createActionRunner((next) => { records = next; }); r.attach(); return { r, records: () => records }; };
  const job = (request, more = {}) => ({ label: 'Suspend', subject: 'operator KOP-A', request, describe: (x) => `now ${x.status}`, ...more });
  it('a second action on the same operator sends nothing until the first answered; another operator is free', async () => {
    const { r, records } = runner();
    const gate = deferred();
    const request = vi.fn(() => gate.promise);
    const first = r.run('KOP-A', job(request));
    expect(await r.run('KOP-A', job(request))).toBe(false);
    expect(await r.run('KOP-A/KKY-R', job(request, { group: 'KOP-A' }))).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(records()['KOP-A']).toMatchObject({ running: 'Suspend', group: 'KOP-A', note: null, started: 1, settled: 0 });
    expect(await r.run('KOP-B', job(async () => ({ status: 'active' }), { subject: 'operator KOP-B' }))).toBe(true);
    gate.resolve({ status: 'suspended' });
    expect(await first).toBe(true);
    expect(records()['KOP-A']).toMatchObject({ running: null, settled: 1, note: { ok: true, text: 'operator KOP-A: now suspended' } });
  });
  it('a failure stays until dismissed or until the same key answers again', async () => {
    const { r, records } = runner();
    const failing = job(() => Promise.reject(Object.assign(new Error('kya_store_timeout'), { status: 503 })), { label: 'Revoke key', subject: 'key KKY-A' });
    await r.run('KKY-A', failing);
    await r.run('KKY-B', job(async () => ({ status: 'revoked' }), { subject: 'key KKY-B' }));
    expect(records()['KKY-A'].note).toEqual({ ok: false, text: 'key KKY-A: Revoke key failed. The database did not answer in time.' });
    const gate = deferred();
    const again = r.run('KKY-A', job(() => gate.promise, { subject: 'key KKY-A' }));
    expect(records()['KKY-A'].note.ok).toBe(false);
    gate.resolve({ status: 'revoked' }); await again;
    expect(records()['KKY-A'].note).toEqual({ ok: true, text: 'key KKY-A: now revoked' });
    r.dismiss('KKY-A');
    expect(records()['KKY-A'].note).toBeNull();
    expect(records()['KKY-B'].note.ok).toBe(true);
  });
  it('after the page unmounted nothing is applied and the caller is told so', async () => {
    const seen = vi.fn();
    const r = createActionRunner(seen); r.attach();
    const gate = deferred();
    const run = r.run('KOP-A', job(() => gate.promise));
    r.detach(); seen.mockClear();
    gate.resolve({ status: 'suspended' });
    expect(await run).toBe(false);
    expect(seen).not.toHaveBeenCalled();
  });
  it('each result can be dismissed; a running one cannot', () => {
    const records = { 'KOP-A': { running: 'Suspend', subject: 'operator KOP-A', note: null, started: 1 }, 'KKY-A': { running: null, subject: 'key KKY-A', note: { ok: false, text: 'key KKY-A: Revoke key failed.' }, started: 1 } };
    const out = html(KyaActionNotes, { records, onDismiss: () => {} });
    expect(out).toContain('operator KOP-A: Suspend is running');
    expect(out).toContain('aria-label="Dismiss: key KKY-A"');
    expect(out).not.toContain('aria-label="Dismiss: operator KOP-A"');
  });
});

describe('KYA markup', () => {
  it('shows the reviewer token masked only', () => {
    stubTokens();
    const out = html(KyaReviewerBar, {});
    expect(out).not.toContain(REVIEWER);
    expect(out).toContain('revi…ue');
  });
  it('without a token it names every step that needs two reviewers', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    expect(text(KyaReviewerBar, {})).toMatch(/Activation without a KYB approve or of a company related to a suspended one, and reinstatement from suspended, need a second, different reviewer/);
  });
  it('action forms have labelled controls and real buttons; no confirmation before it is asked for', () => {
    const out = html(AnalystActionForm, { actions: ['suspend'], subject: 'operator KOP-A', onSubmit: () => {} });
    expect(out).toContain('aria-label="Reason for operator KOP-A"');
    expect(out).toContain('type="button"');
    expect(out).toContain('aria-label="Suspend: operator KOP-A"');
    expect(out).not.toMatch(/Confirm/);
    const busy = html(AnalystActionForm, { actions: ['suspend'], subject: 'operator KOP-A', running: 'Suspend', onSubmit: () => {} });
    expect(busy).toMatch(/<select[^>]*disabled/);
    expect(busy).toMatch(/Suspend is running/);
  });
  it('the pager has nothing to show before the first answer; a button without a page is off but keeps the focus', () => {
    expect(html(KyaPager, { offset: 0, onPage: () => {} })).toBe('');
    const last = html(KyaPager, { offset: 100, shown: 30, total: 130, onPage: () => {} });
    expect(last).toContain('101–130 of 130');
    expect(last).not.toMatch(/ disabled=/);   // the browser takes the focus from a disabled button
    expect(last.match(/<button[^>]*>/g).map(b => b.includes('aria-disabled="true"'))).toEqual([false, true]);
  });
  it('status: an absent component shows a dash, not zeros', () => {
    const out = text(StatusGrid, { s: { core: { enabled: false, reason: 'hash_key_missing' }, ingress: { enabled: false, reason: 'not_started' }, verifier: null, replayStore: null, rateLimits: null, events: null, monitor: { enabled: false, reason: 'core_off' } } });
    expect(out).toContain('hash_key_missing');
    expect(out).not.toMatch(/0 \/ 0/);
    expect(out).toContain('— / — / —');
  });
  it('overview names both counts of operators waiting for a second reviewer and the derived expired mandates', () => {
    const out = text(OverviewBody, { data: {
      hours: 24, operators: { pending: 2 }, agents: {}, keys: {}, credentials: {}, mandates: { active: 1, revoked: 0, expired: 5 },
      kybQueue: { pending: 2, approve: 1, review: 1, decline: 0, awaitingSecondReviewer: 3 }, reinstatementsAwaitingSecondReviewer: 4,
      requests: { total: 9, truncated: true, verdicts: { verified: 9 }, routes: {}, topCodes: { replay: 2 }, verifyMs: { checkout: { p50: 1, p95: 2, samples: 3 }, allRoutes: { p50: 1, p95: 3, samples: 9 } } }
    } });
    expect(out).toMatch(/verify p95: checkouts 2 ms · all routes 3 ms/);
    expect(out).toMatch(/activation:? 3/i);
    expect(out).toMatch(/reinstatement:? 4/i);
    expect(out).toMatch(/expired 5/);
    expect(out).toMatch(/truncated/);
  });
  it('operator facts: pending approval and history as the server sent them', () => {
    const out = text(OperatorFacts, { d: { operator: { operatorId: 'KOP-A', status: 'pending', kyb: { version: 'v', recommendation: 'approve', codes: [], checkedAt: null }, pendingApproval: { action: 'activate', reviewerId: 'r1', at: '2026-12-23T10:00:00.000Z' }, history: [] }, agents: [], keys: [] } });
    expect(out).toMatch(/Waiting for a second reviewer: activate approved by r1/);
  });
  it('agents: a key can be revoked unless it is revoked already', () => {
    const key = (keyRef, status, more = {}) => ({ keyRef, status, expired: false, role: 'agent', validFrom: null, validTo: null, overlapUntil: null, revokedAt: null, revokedBy: null, revocationReason: null, ...more });
    const out = html(AgentsTable, { agents: [{ agentId: 'KAG-A', operatorId: 'KOP-A', purpose: 'shopping', categories: ['books'], keys: [key('KKY-LIVE', 'rotated'), key('KKY-DEAD', 'revoked', { revokedAt: '2026-12-23T10:00:00.000Z', revokedBy: 'platform', revokedByReviewer: 'rev-a', revocationReason: 'abuse_reports' }), key('KKY-GONE', 'revoked', { revokedAt: '2026-12-23T10:00:00.000Z', revokedBy: 'operator', revocationReason: 'key_retired' }), key('KKY-OLD', 'active', { expired: true })] }], records: {}, onRevoke: () => {} });
    expect(out).toContain('aria-label="Reason for key KKY-LIVE"');
    expect(out).not.toContain('aria-label="Reason for key KKY-DEAD"');
    expect(out).toContain('by platform, reviewer rev-a (abuse_reports)');
    expect(out).toContain('by operator (key_retired)');
    expect(out).toMatch(/active<\/span> <span[^>]*>expired/);
  });
  it('mandates: the mask as sent, the derived expired status, both scope lists', () => {
    const out = text(MandatesTable, { status: 'expired', rows: [{ mandateId: 'KMD-A', principal: 'BYR-…WXYZ', agentId: 'KAG-A', operatorId: 'KOP-A', status: 'expired', scope: { currency: 'USD', perPurchaseCapCents: 100, cumulativeCapCents: 1000, counterpartyCount: 2, categories: ['books'] }, spentCents: 500, reservationCount: 1, expiresAt: '2026-12-01T00:00:00.000Z', revokedAt: null }] });
    expect(out).toContain('BYR-…WXYZ');
    expect(out).toContain('expired');
    expect(out).toContain('categories: books · 2 counterparties');
    expect(out).toContain('5.00 USD / 10.00 USD');
  });
  it('requests: a claimed key id is labelled as claimed, a verified one is not', () => {
    const row = (requestId, more) => ({ requestId, ts: '2026-12-23T10:00:00.000Z', route: 'checkout', verdict: 'invalid', codes: ['signature_invalid'], keyRef: null, claimedKeyId: null, httpStatus: 401, verifyMs: 1, ...more });
    const claimed = text(RequestsTable, { rows: [row('KRQ-A', { claimedKeyId: 'some-thumbprint' })] });
    expect(claimed).toMatch(/some-thumbprint claimed, not verified/);
    const known = text(RequestsTable, { rows: [row('KRQ-B', { keyRef: 'KKY-A' })] });
    expect(known).toContain('KKY-A');
    expect(known).not.toContain('claimed');
  });
  it('admin pages without a saved token ask for it and offer no action', () => {
    for (const Page of [KyaOperators, KyaAgents, KyaMandates, KyaVerifications]) {
      const out = html(Page, {});
      expect(out).toMatch(/need the admin token/);
      expect(out).not.toContain('Reviewer token');
    }
  });
});

describe('KYA verifications', () => {
  const V = (over = {}) => ({ verificationId: 'KVR-A', requestId: 'KRQ-A', checkoutId: 'CHK-A', ts: '2026-12-24T10:00:00.000Z', result: 'verified', codes: ['reservation_ok'], mandateCheck: 'in_scope', headroom: 0.5, operatorStanding: 'active', operatorId: 'KOP-A', agentId: 'KAG-A', mandateId: 'KMD-A', reservationId: 'KRS-A', amountCents: 1250, currency: 'USD', hijack: { level: 0, signals: [], pagesRead: 2, pagesFlagged: 0, maxScore: 0, layers: ['rules'], degraded: false }, decision: 'submit', outcome: 'settled', outcomeAt: null, simulated: true, ...over });
  const COUNTS = { verifications: { total: 9, truncated: false, results: { verified: 6, unverified: 1, invalid: 2 }, mandateChecks: { in_scope: 6, out_of_scope: 2, not_checked: 1 }, hijackLevels: { 0: 4, 1: 1, 2: 1, 3: 0 }, hijackDegraded: 3, raisedLater: 1, notFullyChecked: 4, withoutClassifier: 2, outcomes: { settled: 4, released: 1, open: 1 } }, policyActions: { total: 5, truncated: false, byPolicy: { 'TS-KYA-REFUSE': { would_have: 4, flagged: 0, review_queued: 0, executed: 1 } } } };
  it('the page always carries both notes, also without a token', () => {
    const out = text(KyaVerifications, {});
    expect(out).toContain(HIJACK_NOTE);
    expect(out).toContain(policyModeNote(null));   // before the modes are read nothing is claimed
    expect(out).not.toContain(SHADOW_NOTE);
  });
  it('the policy modes are read from the open policy list', async () => {
    const fetch = answer(200, { success: true, data: [] });
    vi.stubGlobal('fetch', fetch);
    await safetyRequest('/policies');
    expect(fetch.mock.calls[0][0]).toBe('/api/trust-safety/policies');
  });
  it('holds without an outcome are shown, split by verification; none, or no count, shows no warning', () => {
    const withHolds = (staleHolds) => ({ ...COUNTS, verifications: { ...COUNTS.verifications, outcomes: { settled: 4, released: 1, conflict: 2, open: 1, outcomeMissing: 3, duplicate: 5, staleHolds } } });
    const out = text(VerificationTiles, { data: withHolds({ total: 6, withVerification: 3, withoutVerification: 2, notChecked: 1, onEndedMandates: 7 }) });
    expect(out).toMatch(/settled 4 · released 1 · conflict 2 · open 1 · outcome not recorded 3 · duplicate 5/);
    expect(out).not.toMatch(/ended/);
    expect(out).toMatch(/6 reservations older than 15 minutes have no outcome .*3 with a verification · 2 without one · 1 made before this window or not checked/);
    expect(text(VerificationTiles, { data: withHolds({ total: 0, withVerification: 0, withoutVerification: 0, notChecked: 0, onEndedMandates: 7 }) })).not.toMatch(/older than 15 minutes/);
  });
  it('four tiles: results, outside the mandate, hijack signals with the incomplete checks, policy records', () => {
    const out = text(VerificationTiles, { data: COUNTS });
    expect(html(VerificationTiles, { data: COUNTS }).match(/data-tile/g)).toHaveLength(4);
    expect(out).toMatch(/Agent checkouts 9 verified 6 · unverified 1 · invalid 2/);
    expect(out).toMatch(/Outside the mandate 2 agent answered invalid; still handed to Payments while the policies only record/);
    expect(out).toMatch(/Hijack level 2 or 3 1 of 6 checkouts, by the higher of both checks · 1 of these reached level 2 or 3 only in the second check · 4 still not fully checked · 2 without the page classifier · Payments saw the level of the first check · the earlier kya-hijack-v2 found 0 of 24 in its held-out test/);
    expect(out).toMatch(/Policy records 5 would have 4 · flagged 0 · review queued 0 · executed 1/);
  });
  it('without migration 031 the tiles say so and show no zero', () => {
    const out = text(VerificationTiles, { data: { verifications: null, policyActions: null, verificationMigrationRequired: true } });
    expect(out).toMatch(/migration 031/);
    expect(out).not.toMatch(/\d+ of|Agent checkouts/);
  });
  it('the table: every column; an unassessed hijack column does not read as clear; the note stands beside it', () => {
    const out = text(VerificationsTable, { rows: [V(), V({ verificationId: 'KVR-B', result: 'invalid', codes: ['over_per_purchase_cap'], mandateCheck: 'out_of_scope', headroom: null, reservationId: null, outcome: null })], onOpen: () => {} });
    for (const h of ['Time', 'Result', 'Reasons', 'Mandate check', 'Headroom', 'Operator', 'Hijack level and signals', 'Decision', 'Outcome']) expect(out, h).toContain(h);
    expect(out).toContain('over_per_purchase_cap');
    expect(out).toContain('out of scope');
    expect(out).toContain('50 %');
    expect(out).toMatch(/not checked/);
    expect(out).toContain('not proof of safety');
    expect(html(VerificationsTable, { rows: [V()], onOpen: () => {} })).toContain('aria-label="Details of verification KVR-A"');
    expect(text(VerificationsTable, { rows: [], onOpen: () => {} })).toMatch(/No agent checkouts/);
  });
  it('the detail: ids, amount and the actions with their mode', () => {
    const out = text(VerificationFacts, { d: { verification: V(), actions: [{ actionId: 'KAC-A', policyId: 'TS-KYA-REFUSE', policyVersion: 1, mode: 'shadow', fallback: null, outcome: 'would_have', reasonCodes: ['replay'], ts: '2026-12-24T10:00:00.000Z', subjectKind: 'checkout' }] } });
    expect(out).toContain('12.50 USD');
    expect(out).toMatch(/TS-KYA-REFUSE would have \(shadow\) replay/);
    expect(text(VerificationFacts, { d: { verification: V(), actions: [] } })).toMatch(/No policy fired/);
  });
  it('status: what waits, what was cut and what was incomplete; a part that is off shows its reason', () => {
    const s = { verification: { enabled: true, reason: null, written: 7, failed: 1, pending: 0, actionWritePending: 2, sweepTruncated: 3 }, settlement: { settled: 4, released: 1, conflict: 0, retryPending: 5, issuerReady: false, sweepTruncated: 6 }, hijack: { enabled: true, assessed: 6, degraded: 4, incomplete: 3, unavailable: 2, lastFailureCode: 'scan_unavailable' } };
    const out = text(VerificationGrid, { s });
    expect(out).toMatch(/Action writes pending 2/);
    expect(out).toMatch(/Issuer events not ready/);
    expect(out).toMatch(/Issuer events kept for a retry 5/);
    expect(out).toMatch(/Sweeps cut short \(verification \/ settlement\) 3 \/ 6/);
    expect(out).toMatch(/Hijack checks 6 4 incomplete/);
    expect(out).toMatch(/Page scans incomplete \/ unavailable 3 \/ 2/);
    expect(out).toContain('hijack: last failure scan_unavailable');
    const off = text(VerificationGrid, { s: { verification: { enabled: false, reason: 'migration_031_missing' }, settlement: null, hijack: null } });
    expect(off).toContain('migration_031_missing');
    expect(off).not.toMatch(/\b0\b/);
  });
  it('the overview shows the K2 counts, and stays whole without them', () => {
    const base = { hours: 24, operators: { active: 1 }, requests: { verdicts: {} } };
    expect(text(OverviewBody, { data: { ...base, ...COUNTS } })).toMatch(/Agent checkouts 9/);
    expect(text(OverviewBody, { data: base })).not.toMatch(/Agent checkouts/);
  });
});
