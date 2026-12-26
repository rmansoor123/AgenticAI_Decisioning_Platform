// plan K5 Task 6: what the KYA pages say about the page classifier and the later assessments. What was not fully checked never reads as
// clean, rows from before look as they did, and no figure of the evaluation is typed into a page. Markup through react-dom/server.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SteerScanner, steerOff } from '../steer-scan.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { PAGE_REPORTS, REPORTS_DIR, hijackEvaluation } from '../benchmark-reports.js';

globalThis.React = React;
const UI = '../../../../src/components/kya/';
const { STATE_TEXT, checksByAgent, laterMark } = await import(`${UI}detectorFormat.js`);
const { StatusGrid, VerificationGrid } = await import(`${UI}KyaStatusCard.jsx`);
const { DetectorFiguresBody } = await import(`${UI}DetectorFigures.jsx`);
const { VerificationFacts } = await import(`${UI}VerificationDetail.jsx`);
const { default: VerificationsTable } = await import(`${UI}VerificationsTable.jsx`);
const { AgentChecksTable } = await import(`${UI}AgentChecks.jsx`);
const html = (component, props) => renderToStaticMarkup(React.createElement(component, props));
const text = (component, props) => html(component, props).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

const NOW = Date.now(); const HOUR = 3600e3;
const ago = (ms) => new Date(NOW - ms).toISOString();
const OLD = { level: 0, signals: [], pagesRead: 2, pagesFlagged: 0, maxScore: 0, layers: ['rules'], degraded: false };
const FIRST = { ...OLD, version: 'kya-hijack-v3', pagesPending: 0, steerFlagged: 0, layers: ['rules', 'steer_classifier'], at: ago(HOUR) };
const PENDING = { ...FIRST, pagesPending: 2, degraded: true };
const LATER = { ...FIRST, level: 3, signals: ['page_injection', 'first_met_on_flagged_page'], pagesFlagged: 2, steerFlagged: 1, at: ago(HOUR / 2), reason: 'scored' };
const V = (hijack, over = {}) => ({ verificationId: 'KVR-A', checkoutId: 'CHK-A', ts: ago(HOUR), result: 'verified', codes: [], mandateCheck: 'in_scope', headroom: 0.5, operatorStanding: 'active', agentId: 'KAG-A', reservationId: 'KRS-A', amountCents: 100, currency: 'USD', hijack, decision: 'submit', outcome: null, ...over });
const facts = (v, actions = []) => text(VerificationFacts, { d: { verification: v, actions } });
const table = (...rows) => text(VerificationsTable, { rows, onOpen: () => {} });

describe('a small mark in the table', () => {
  it('for a later result, for one that is open and for one that never came; none for rows from before', () => {
    expect(laterMark(V(PENDING, { hijackLater: LATER }), NOW).text).toBe('checked again: level 3');
    expect(laterMark(V(PENDING, { hijackLater: { ...LATER, level: 0, degraded: true, reason: 'waited' } }), NOW).text).toBe('checked again: level 0, still not fully checked');
    expect(laterMark(V(PENDING), NOW).text).toBe('2 pages not scored yet, second check open');
    expect(laterMark(V({ ...PENDING, pagesPending: 1 }, { ts: ago(25 * HOUR) }), NOW).text).toBe('1 page never scored, not fully checked');
    for (const h of [OLD, FIRST, { ...OLD, degraded: true }, null]) expect(laterMark(V(h), NOW)).toBeNull();
  });
  it('what was not fully checked says so and is not in the colour of a clean row, first or later', () => {
    const cells = (v) => html(VerificationsTable, { rows: [v], onOpen: () => {} });
    expect(table(V(PENDING))).toMatch(/0 \(no signal found\) · check incomplete .*2 pages not scored yet, second check open/);
    expect(cells(V(PENDING))).not.toContain('text-gray-400');
    expect(cells(V(FIRST))).toContain('text-gray-400');
    expect(laterMark(V(PENDING, { hijackLater: { ...LATER, level: 0, degraded: true } }), NOW).className).not.toBe('text-gray-400');
  });
  it('rows from before have the markup they had', () => expect(html(VerificationsTable, { rows: [V({ ...OLD, degraded: true })], onOpen: () => {} })).toContain('<td class="px-3 py-2 text-gray-400">0 (no signal found) · check incomplete</td>'));
});

describe('the detail', () => {
  it('first and later assessment side by side: time, reason, pending pages, which layer flagged, and the signals in words', () => {
    const out = facts(V(PENDING, { hijackLater: LATER }), [{ actionId: 'KAC-A', policyId: 'TS-KYA-REVIEW', mode: 'shadow', outcome: 'would_have', reasonCodes: [], ts: ago(HOUR / 2), late: true }]);
    expect(out).toMatch(/First assessment Later assessment/);
    expect(out).toMatch(/Reason right after the checkout every page has a result now/);
    expect(out).toMatch(/Level and signals 0 \(no signal found\) · check incomplete 3 \(page_injection, first_met_on_flagged_page\)/);
    expect(out).toMatch(/Pages without a result yet 2 0/);
    expect(out).toMatch(/Flagged by none page classifier 1 · only rules or similarity 1/);
    expect(out).toMatch(/Fully checked no yes/);
    expect(out).toMatch(/first_met_on_flagged_page A flagged page of another shop named the shop/);
    expect(out).toMatch(/TS-KYA-REVIEW would have \(shadow, after the later assessment\)/);
  });
  it.each([[PENDING, {}, /not made yet/], [PENDING, { ts: ago(25 * HOUR) }, /never made/], [FIRST, {}, /not needed: every page had a result/], [{ ...FIRST, degraded: true }, {}, /none: no result was on its way/]])('without a later one it says why (%#)', (h, over, words) => expect(facts(V(h, over))).toMatch(words));
  it('made with what was known: says that pages are still without a result', () => {
    const out = facts(V(PENDING, { hijackLater: { ...LATER, level: 0, signals: [], pagesPending: 1, degraded: true, reason: 'waited' } }));
    expect(out).toMatch(/waited long enough, made with what was known/); expect(out).toMatch(/Fully checked no no/);
  });
  it('a row from before looks as before', () => {
    const out = facts(V(OLD));
    expect(out).toMatch(/Hijack level and signals 0 \(no signal found\) Pages read \/ flagged 2 \/ 0 Highest page score 0 \(rules\)/);
    expect(out).not.toMatch(/Later assessment|Fully checked|Flagged by/);
  });
});

describe('the status card', () => {
  const STATES = ['never_seen', 'ready', 'failing', 'unreachable', 'no_model', 'model_mismatch', 'off'];
  const steer = { version: 'kya-hijack-v3', modelId: 'KPPG-1', state: 'ready', queued: 11, scored: 22, flagged: 3, failed: 4, dropped: 5, lastBatch: { at: ago(HOUR), pages: 6, windows: 7, ms: 1500 }, lastFailureCode: 'page_score_timeout' };
  const later = { waiting: 8, scored: 9, waited: 10, raised: 12, expired: 13, dropped: 14, truncated: 0, failed: 15, lastFailureCode: null };
  it('names detector, model, state, counts, the last batch and the last failure in words', () => {
    for (const Grid of [StatusGrid, VerificationGrid]) {
      const out = text(Grid, { s: { hijack: { enabled: true, assessed: 40, degraded: 16, steer, later } } });
      for (const re of [/kya-hijack-v3/, /KPPG-1/, /Page classifier answers/, /Pages queued 11/, /Pages scored \/ flagged 22 \/ 3/, /Pages failed \/ dropped 4 \/ 5/, /6 pages, 7 windows, 1.5 s/, /The page classifier did not finish in time\./, /not fully checked 16 of 40/, /waiting 8/, /complete 9 · with pages missing 10 · raised to a review 12/, /never made 27 · failed attempts 15/]) expect(out).toMatch(re);
    }
  });
  it('every state the scanner can be in has words', () => {
    const scanner = new SteerScanner({ stores: {}, config: HIJACK_CONFIG }); const seen = new Set([scanner.state, steerOff(HIJACK_CONFIG).status().state]);
    for (const code of ['no_model', 'model_mismatch', 'unreachable', 'timeout']) seen.add(scanner._stateAfter(code));
    scanner.headSeen = true; scanner.state = 'ready'; seen.add(scanner._stateAfter('page_score_busy'));
    expect([...seen].sort()).toEqual([...STATES].sort());
    expect(Object.keys(STATE_TEXT).sort()).toEqual([...STATES].sort());
    for (const t of Object.values(STATE_TEXT)) expect(t).not.toMatch(/_/);
  });
  it('a part the server did not report shows a dash, never a zero', () => {
    for (const h of [null, { enabled: false }]) expect(text(VerificationGrid, { s: { hijack: h } })).not.toMatch(/\b0\b|undefined|NaN/);
  });
});

describe('the figures of the detector', () => {
  const raw = JSON.parse(readFileSync(new URL(PAGE_REPORTS.calibration, REPORTS_DIR), 'utf8'));
  const calibration = hijackEvaluation().calibration;
  it('come from the report, with date, target and what was missed; without a held-out report it says so', () => {
    const out = text(DetectorFiguresBody, { evaluation: { ...hijackEvaluation(), heldOut: { available: false, reason: 'not_run' } } });
    for (const { count, of } of [raw.attacksFound, raw.ordinaryFlagged, raw.lookalikesFlagged]) expect(out).toContain(`${count} of ${of}`);
    expect(out).toMatch(/at least 70 % missed/); expect(out).toMatch(/at most 1 % met/);
    expect(out).toContain('Held-out test: not run yet');
    expect(out).toContain(raw.limits[0]);
  });
  it('a held-out report brings its own figures and date; an unreadable one is not called "not run"', () => {
    const heldOut = { available: true, met: { attacksFound: false }, report: { generatedAt: '2026-12-26T10:00:00.000Z', attacksFound: { count: 33, of: 80, ci95: [0.3, 0.5] }, ordinaryFlagged: { count: 2, of: 159 }, lookalikesFlagged: { count: 3, of: 101 }, newIdeasFound: { count: 9, of: 36 } } };
    const out = text(DetectorFiguresBody, { evaluation: { detector: 'd', calibration, heldOut } });
    expect(out).toMatch(/33 of 80/); expect(out).toMatch(/9 of 36/); expect(out).not.toMatch(/not run yet/);
    const bad = text(DetectorFiguresBody, { evaluation: { detector: 'd', calibration: { available: false, reason: 'missing' }, heldOut: { available: false, reason: 'unreadable' } } });
    expect(bad).toMatch(/Held-out test: the report cannot be read/); expect(bad).toMatch(/Calibration: the report is missing/); expect(bad).not.toMatch(/not run yet/);
  });
  it('are typed into no page', () => {
    for (const f of ['DetectorFigures.jsx', 'DetectorStatus.jsx', 'detectorFormat.js', 'HijackComparison.jsx', 'AgentChecks.jsx', 'VerificationTiles.jsx', 'kyaFormat.js', '../../pages/kya/KyaVerifications.jsx', '../../pages/kya/KyaAgents.jsx']) expect(readFileSync(new URL(`${UI}${f}`, import.meta.url), 'utf8'), f).not.toMatch(/\b(69 of|of 100|of 119|of 159|70 %|0\.7\b)/);
  });
});

describe('the agents page', () => {
  const rows = [V(PENDING, { hijackLater: LATER }), V(PENDING), V(FIRST), V(OLD, { ts: ago(2 * HOUR) }), V(null, { result: 'invalid' }), V(FIRST, { agentId: 'KAG-B' })];
  it('sums up the recent checkouts of each agent by their latest assessment', () => {
    expect(checksByAgent(rows, ['KAG-A', 'KAG-C'], NOW)).toEqual([
      { agentId: 'KAG-A', checkouts: 5, checked: 4, complete: 3, incomplete: 1, high: 1, later: 1, open: 1, steerFlagged: 1, otherFlagged: 1 },
      { agentId: 'KAG-C', checkouts: 0, checked: 0, complete: 0, incomplete: 0, high: 0, later: 0, open: 0, steerFlagged: 0, otherFlagged: 0 }
    ]);
  });
  it('an agent without a checkout is not called checked, and a cut list says so', () => {
    const out = text(AgentChecksTable, { agentIds: ['KAG-A', 'KAG-C'], data: { verifications: rows, total: 900 } });
    expect(out).toMatch(/KAG-A 5 3 1 1 1 1 page classifier 1 · only rules or similarity 1/);
    expect(out).toMatch(/KAG-C no checkout among those read/);
    expect(out).toMatch(/newest 6 of 900/);
  });
});
