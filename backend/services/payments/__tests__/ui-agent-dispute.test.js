// plan K4 Task 6: a dispute about an agent purchase on the Disputes page. Approved sentences are picked and ordered, never typed; what
// the editor builds passes the server's own check; what speaks against the purchase cannot be left out; and no fact reads as more than it is.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as React from 'react';
import { readFileSync } from 'fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { AGENT_FACT_KINDS, FACT_KINDS, PACKET_LIMITS, checkPacket, isAdverse, manualPacket } from '../../../agents/core/payment-risk/representment.js';
import { REASON_CATEGORIES } from '../../../agents/core/payment-risk/disputes.js';
import { disputeDetailView } from '../disputes/views.js';
import { phrasesFor } from '../disputes/evidence-config.js';

globalThis.React = React;
const UI = '../../../../src/';
const P = await import(`${UI}components/payments/disputes/agentPacket.js`);
const { actionErrorText, agentFactText, AGENT_VERDICT_TEXT, NO_FREE_TEXT, reviewText } = await import(`${UI}components/payments/disputes/disputesFormat.js`);
const { default: AgentPacketEditor } = await import(`${UI}components/payments/disputes/AgentPacketEditor.jsx`);
const { default: AgentEvidenceNotes } = await import(`${UI}components/payments/disputes/AgentEvidenceNotes.jsx`);
const { DisputeBody } = await import(`${UI}components/payments/disputes/DisputeDetail.jsx`);
const html = (c, props) => renderToStaticMarkup(React.createElement(c, props));
const text = (c, props) => html(c, props).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"');
afterEach(() => vi.unstubAllGlobals());

const VALUES = { three_ds: 'frictionless', liability_shift: true, cvv_result: 'match', avs_country: 'match', device_continuity: 2, shipping_continuity: 1, prior_undisputed: 3, account_age: 200, delivery: 'digital_goods', item_class: 'electronics', refund_processed: 5, amount: 49.99, order_date: '2026-12-10' };
const GOOD = { agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: 1, charged_account: 'same' };
const factsOf = (values) => [...FACT_KINDS, ...(Object.keys(values).some(k => AGENT_FACT_KINDS.includes(k)) ? AGENT_FACT_KINDS : [])].map((kind, i) => ({ id: `F${i + 1}`, kind, value: values[kind] ?? null, available: values[kind] !== undefined && values[kind] !== null }));
function viewOf(values, category = 'fraud', over = {}) {
  const facts = factsOf(values);
  const ev = { facts, packet: { version: 2, source: 'manual', ...manualPacket(facts, category, { phrases: phrasesFor(facts) }) }, draft: { status: 'not_requested' }, reviews: [], agentEvidence: 'read', assembledAt: '2026-12-20T12:00:00.000Z', ...over };
  const d = { disputeId: 'PDS-aaaaaaaaaaaaaaaaaaaa', checkoutId: 'CHK-1', network: 'visa', reasonCode: '10.4', reasonCategory: category, amount: 49.99, currency: 'USD', openedAt: '2026-12-20T12:00:00.000Z', dueAt: '2027-01-20T12:00:00.000Z', state: 'evidence_due', dayMs: 86400000 };
  return { facts, d: disputeDetailView(d, ev, { nowMs: Date.parse('2026-12-20T13:00:00.000Z'), escalateDays: 3 }) };
}
const passes = (sections, facts) => checkPacket({ sections }, facts, { phrases: phrasesFor(facts) }).codes;
const setAll = (state, picked) => state.map(s => ({ ...s, rows: s.rows.map(r => ({ ...r, picked })) }));

describe('the view of an agent dispute', () => {
  it('marks agent and adverse facts and gives the headings; an ordinary dispute gets none of it', () => {
    const { d } = viewOf({ ...VALUES, ...GOOD, mandate_scope: 'out_of_scope' });
    expect(d.evidence.facts.filter(f => f.agent).map(f => f.kind)).toEqual(AGENT_FACT_KINDS);
    expect(d.evidence.facts.filter(f => f.adverse).map(f => f.kind)).toEqual(['mandate_scope']);
    expect(d.evidence.template.map(s => s.heading)).toEqual(['Cardholder authentication', 'Agent authorization', 'Account history', 'Order', 'Evidence']);
    const plain = viewOf(VALUES).d.evidence; expect(plain).not.toHaveProperty('template'); for (const f of plain.facts) expect(Object.keys(f)).toEqual(['id', 'kind', 'value', 'available']);
  });
});

describe('picking and ordering approved sentences', () => {
  it('for every category and every subset it matters for, what the editor builds passes the server check', () => {
    for (const category of REASON_CATEGORIES) for (const values of [{ ...VALUES, ...GOOD }, { ...VALUES, ...GOOD, three_ds: null, delivery: null }, { ...VALUES, ...GOOD, mandate_scope: 'out_of_scope', agent_key: 'suspected' }, { amount: 5, order_date: '2026-12-10', ...GOOD, charged_account: null }]) {
      const { facts, d } = viewOf(values, category); const start = P.initialSections(d.evidence);
      expect(passes(P.packetOf(start), facts)).toEqual([]);
      for (const s of start) for (const r of s.rows) {   // each sentence alone, with what speaks against the purchase beside it
        const one = setAll(start, false).map(x => ({ ...x, rows: x.rows.map(y => ({ ...y, picked: y.id === r.id || y.adverse })) }));
        for (const sentence of r.sentences) expect([category, r.kind, sentence, passes(P.packetOf(one.map(x => ({ ...x, rows: x.rows.map(y => (y.id === r.id ? { ...y, sentence } : y)) }))), facts)]).toEqual([category, r.kind, sentence, []]);
      }
    }
  });
  it('starts from the packet on screen and keeps its order', () => {
    const { d } = viewOf({ ...VALUES, ...GOOD }); const packet = { ...d.evidence.packet, sections: [{ heading: 'Order', claims: [{ text: 'Order date: 2026-12-10.', cites: ['F13'] }, { text: 'Order amount: $49.99.', cites: ['F12'] }] }] };
    const state = P.initialSections({ ...d.evidence, packet });
    expect(P.packetOf(state)).toEqual(packet.sections);
  });
  it('moves rows and sections', () => {
    const { d } = viewOf({ ...VALUES, ...GOOD }); const s = P.initialSections(d.evidence); const first = s[0].rows.map(r => r.id);
    expect(P.moveRow(s, 0, 0, 1)[0].rows.map(r => r.id)).toEqual([first[1], first[0], ...first.slice(2)]);
    expect(P.moveRow(s, 0, 0, -1)).toBe(s); expect(P.moveSection(s, 0, 1).map(x => x.heading).slice(0, 2)).toEqual([s[1].heading, s[0].heading]); expect(P.moveSection(s, 0, -1)).toBe(s);
  });
  it('a packet that leaves out what speaks against the purchase is not sent, and the text names it', () => {
    const { facts, d } = viewOf({ ...VALUES, ...GOOD, mandate_scope: 'out_of_scope' }); const state = P.initialSections(d.evidence).map(s => ({ ...s, rows: s.rows.map(r => ({ ...r, picked: r.kind === 'agent_signature' })) }));
    expect(passes(P.packetOf(state), facts)).toEqual(['adverse_fact_omitted']); expect(P.packetProblems(state).join()).toMatch(/purchase and mandate/i);
    expect(facts.filter(isAdverse)).toHaveLength(1);
    expect(P.packetProblems(setAll(state, false)).join()).toMatch(/at least one/i);
  });
  it('more claims under a heading than the server takes are named', () => {
    const { d } = viewOf({ ...VALUES, ...GOOD }, 'credit_not_processed'); const state = setAll(P.initialSections(d.evidence), true); const most = Math.max(...state.map(s => s.rows.length));
    expect(P.MAX_CLAIMS).toBe(PACKET_LIMITS.claims); expect(most > PACKET_LIMITS.claims).toBe(P.packetProblems(state).some(p => /at most 8/.test(p)));
  });
  it('the editor has no text field and says why', () => {
    const { d } = viewOf({ ...VALUES, ...GOOD }); const h = html(AgentPacketEditor, { evidence: d.evidence, busy: false, onSave: () => {}, onCancel: () => {} });
    expect(h).not.toMatch(/<textarea|type="text"/); expect(h).toContain('type="checkbox"'); expect(text(AgentPacketEditor, { evidence: d.evidence, busy: false, onSave: () => {}, onCancel: () => {} })).toContain(NO_FREE_TEXT);
    expect(NO_FREE_TEXT).toMatch(/what the account holder knew or wanted/);
    const busy = html(AgentPacketEditor, { evidence: d.evidence, busy: true, onSave: () => {}, onCancel: () => {} }); expect([...busy.matchAll(/<(?:button|input|select)\b[^>]*>/g)].every(m => / disabled=""/.test(m[0]))).toBe(true);
  });
});

describe('what stands beside the facts', () => {
  const evidence = (over = {}, values = GOOD) => ({ ...viewOf({ ...VALUES, ...values }).d.evidence, ...over });
  it('evidence that supports says nothing about manipulation or the truth of the complaint', () => {
    expect(text(AgentEvidenceNotes, { evidence: evidence() })).toMatch(/say nothing about whether the agent was manipulated/); for (const v of ['supports', 'contradicts', 'incomplete']) expect(AGENT_VERDICT_TEXT[v]).toBeTruthy();
  });
  it('unavailable is not "no evidence"; an adverse fact seen at a refused submit is named with what to do', () => {
    expect(text(AgentEvidenceNotes, { evidence: evidence({ agentEvidence: 'unavailable', agentVerdict: 'incomplete' }) })).toMatch(/could not be read.*not mean/is);
    expect(text(AgentEvidenceNotes, { evidence: evidence({ adverseSeen: [{ kind: 'agent_key', value: 'compromised', at: '2026-12-21T12:00:00.000Z' }] }) })).toMatch(/reported as compromised.*2026-12-21 12:00:00.*reassemble/is);
  });
  it('facts in words: another account, not confirmed since, not available', () => {
    expect(agentFactText({ kind: 'charged_account', value: 'different', available: true })).toMatch(/not the account of the mandate/);
    expect(agentFactText({ kind: 'charged_account', value: 'not_compared', available: true })).toMatch(/not compared/);
    expect(agentFactText({ kind: 'agent_key', value: 'compromised', available: true, notConfirmedSince: '2026-12-21T12:00:00.000Z' })).toMatch(/not confirmed since 2026-12-21 12:00:00/);
    expect(agentFactText({ kind: 'agent_key', value: null, available: false })).toBe('not available'); expect(agentFactText({ kind: 'mandate_cap', value: 100, available: true })).toBe('$100.00');
  });
  it('a reassembly says what changed', () => expect(reviewText({ action: 'reassemble', packetVersion: 3, reviewerId: 'ana', changed: [{ kind: 'mandate_scope', from: 'in_scope', to: 'out_of_scope' }, { kind: 'agent_key', from: null, to: 'good' }] })).toBe('reassemble v3 by ana (purchase and mandate: inside the mandate → outside the mandate; agent key: not known → in good standing)'));
});

describe('actions on the page', () => {
  const body = (d, over = {}) => ({ d, notice: null, busy: false, editing: false, confirming: null, reason: 'not_worth_contesting', act: () => {}, setEditing: () => {}, setConfirming: () => {}, setReason: () => {}, ...over });
  const button = (h, label) => h.match(new RegExp(`<button[^>]*>(?:(?!</button>).)*${label}`))?.[0].match(/<button[^>]*>/g).at(-1) ?? null;
  it('an agent dispute offers to reassemble; an ordinary one does not, unless the server said that its agent facts are missing', () => {
    expect(html(DisputeBody, body(viewOf({ ...VALUES, ...GOOD }).d))).toMatch(/Reassemble/); expect(html(DisputeBody, body(viewOf(VALUES).d))).not.toMatch(/Reassemble/);
    expect(html(DisputeBody, body(viewOf(VALUES).d, { notice: { code: 'agent_evidence_missing', text: 'x' } }))).toMatch(/Reassemble/);
  });
  it('with an adverse fact that is not in the packet yet, approving, editing and submitting wait for the reassembly', () => {
    const { d } = viewOf({ ...VALUES, ...GOOD }, 'fraud', { adverseSeen: [{ kind: 'agent_key', value: 'compromised', available: true, at: '2026-12-21T12:00:00.000Z' }] }); const h = html(DisputeBody, body(d));
    for (const label of ['Approve', 'Edit']) expect(button(h, label), label).toMatch(/disabled=""/); expect(button(h, 'Reassemble')).not.toMatch(/disabled=""/);
    d.evidence.packet.approvedBy = 'ana'; expect(button(html(DisputeBody, body(d)), 'Submit to issuer')).toMatch(/disabled=""/);
  });
  it('while a request runs every button is disabled', () => { const h = html(DisputeBody, body(viewOf({ ...VALUES, ...GOOD }).d, { busy: true })); expect([...h.matchAll(/<button\b[^>]*>/g)].every(m => / disabled=""/.test(m[0]))).toBe(true); });
  it('the codes of agent disputes have sentences; the others stay as they are', () => {
    for (const code of ['agent_evidence_changed', 'agent_evidence_unavailable', 'agent_evidence_missing', 'not_an_agent_dispute', 'checkout_unavailable']) { expect(actionErrorText({ message: code })).not.toBe(code); expect(readFileSync(new URL('../disputes/dispute-service.js', import.meta.url), 'utf8')).toContain(`'${code}'`); }
    expect(actionErrorText({ message: 'agent_evidence_changed', codes: ['agent_key', 'mandate_scope'] })).toMatch(/agent key, purchase and mandate/);
    for (const code of ['not_approved_sentence', 'heading_not_in_template', 'adverse_fact_omitted']) expect(actionErrorText({ message: 'packet_check_failed', codes: [code] })).not.toContain(code);
    expect(actionErrorText({ message: 'packet_check_failed', codes: ['uncited_claim', 'invented_number'] })).toBe('packet_check_failed: uncited_claim, invented_number'); expect(actionErrorText({ message: 'constructor' })).toBe('constructor');
  });
  it('the page opens the dispute of its address, and only an id', () => {
    expect(P.disputeFromSearch(new URLSearchParams('dispute=PDS-aaaaaaaaaaaaaaaaaaaa'))).toBe('PDS-aaaaaaaaaaaaaaaaaaaa');
    for (const q of ['', 'dispute=', 'dispute=../x', 'dispute=KLB-AAAAAAAAAAAAAAAA']) expect(P.disputeFromSearch(new URLSearchParams(q))).toBeNull();
    expect(readFileSync(new URL(`${UI}pages/payments/Disputes.jsx`, import.meta.url), 'utf8')).toMatch(/useSearchParams/);
  });
});
