// Plan P3 Task 12: pure UI helpers for the Disputes and Losses pages; static checks on the new files (no raw HTML, no
// browser dialogs, the reviewer token only through the shared helper, the simulated-decision disclosure shown).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { STATE_CLASS, STATE_LABELS, query, deadlineText, parseCites, toEditable, fromEditable, factValueText, strengthText, amountUsdOk, actionErrorText, DISCLOSURE_TEXT, SOURCE_LABELS } from '../../../../src/components/payments/disputes/disputesFormat.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');
const FILES = ['components/payments/disputes/ReviewerBar.jsx', 'components/payments/disputes/DisputesQueue.jsx', 'components/payments/disputes/DisputeDetail.jsx', 'components/payments/disputes/PacketEditor.jsx', 'components/payments/disputes/LossesSummaryCard.jsx', 'components/payments/disputes/LossesTable.jsx', 'components/payments/disputes/LossActionForm.jsx', 'components/payments/disputes/DisputesOverviewCard.jsx', 'pages/payments/Disputes.jsx', 'pages/payments/Losses.jsx'];

describe('disputes UI helpers', () => {
  it('labels and colours every state; builds queries without empty or "all" values', () => {
    expect(Object.keys(STATE_CLASS)).toEqual(['received', 'opened', 'evidence_due', 'submitted', 'won', 'lost', 'accepted']);
    expect(Object.keys(STATE_LABELS)).toEqual(Object.keys(STATE_CLASS));
    expect(query({ hours: 24, state: 'all', limit: 50, source: null })).toBe('?hours=24&limit=50');
    expect(query({})).toBe('');
    expect(Object.keys(SOURCE_LABELS)).toEqual(['chargeback_lost', 'chargeback_accepted', 'write_off', 'refund', 'ato_funds_lost']);
  });
  it('deadline, facts, strength and amounts', () => {
    expect(deadlineText({ deadline: 'near', dueAt: '2026-12-20T12:20:00.000Z' })).toBe('deadline near · due 2026-12-20 12:20 UTC');
    expect(deadlineText({ deadline: 'none', dueAt: '2026-12-20T12:20:00.000Z' })).toBe('—');
    expect(factValueText({ value: true, available: true })).toBe('yes');
    expect(factValueText({ value: 'unavailable', available: false })).toBe('not available');
    expect(factValueText({ value: 49.99, available: true })).toBe('49.99');
    expect(strengthText(0.8462)).toBe('85%');
    expect(strengthText(null)).toBe('—');
    expect([amountUsdOk('20'), amountUsdOk('20.5'), amountUsdOk('0'), amountUsdOk('-1'), amountUsdOk('1.005'), amountUsdOk('x')]).toEqual([true, true, false, false, false, false]);
  });
  it('round-trips a packet through the editor rows; cites are parsed strictly', () => {
    const packet = { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }, { text: 'Order date: 2026-12-10.', cites: ['F12', 'F13'] }] }] };
    const rows = toEditable(packet);
    expect(rows[0].claims[1].cites).toBe('F12, F13');
    expect(fromEditable(rows)).toEqual(packet.sections);
    expect(parseCites(' f1, F2 F2;F3 x9 F100')).toEqual(['F1', 'F2', 'F3']);
  });
  it('action errors explain a missing reviewer token and list check codes', () => {
    expect(actionErrorText({ reviewerRequired: true })).toMatch(/reviewer token/);
    expect(actionErrorText({ message: 'packet_check_failed', codes: ['uncited_claim', 'invented_number'] })).toBe('packet_check_failed: uncited_claim, invented_number');
    expect(actionErrorText({ message: 'deadline_passed' })).toBe('deadline_passed');
    expect(DISCLOSURE_TEXT.issuer_decisions_simulated).toMatch(/simulated issuer/);
  });
});

describe('static checks on the pages', () => {
  it.each(FILES)('%s: React children only, no browser dialogs, no page padding wrapper, no raw token header', (f) => {
    const src = read(f);
    expect(src).not.toMatch(/dangerouslySetInnerHTML|window\.confirm|\balert\(|\bprompt\(|\bconfirm\(/);
    expect(src).not.toMatch(/X-Safety-Reviewer-Token|x-safety-reviewer-token/);
    expect(src).not.toMatch(/buyerId|cardToken|fingerprint|targetRef/);
  });
  it('pages are wired: routes, sidebar, overview card, disclosure on the Losses and Disputes pages', () => {
    expect(read('App.jsx')).toMatch(/path="\/payments\/disputes" element={<Disputes \/>}/);
    expect(read('App.jsx')).toMatch(/path="\/payments\/losses" element={<Losses \/>}/);
    expect(read('components/Layout.jsx')).toMatch(/Payment Disputes', href: '\/payments\/disputes'/);
    expect(read('pages/payments/PaymentsOverview.jsx')).toMatch(/DisputesOverviewCard/);
    for (const f of ['components/payments/disputes/LossesSummaryCard.jsx', 'components/payments/disputes/DisputeDetail.jsx', 'components/payments/disputes/DisputesOverviewCard.jsx']) expect(read(f)).toMatch(/DISCLOSURE_TEXT/);
  });
});
