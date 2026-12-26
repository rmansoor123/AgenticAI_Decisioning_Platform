// plan K4 Task 6: the Liability page. Every party, rule, fact, status, flag and code has words; who may do what is said before the click;
// a suggestion never reads as a decision; what could not be read never reads as 0. No DOM: markup through react-dom/server.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { LIABILITY_PARTIES, LIABILITY_RULES } from '../../../agents/core/agent-identity/liability.js';
import { INFO_CODES, INVALID_CODES, UNVERIFIED_CODES } from '../../../agents/core/agent-identity/reason-codes.js';
import { CLIENT_REF_RE } from '../ids.js';
import { KYA_CODES } from '../public-codes.js';
import { LIABILITY_STATUSES } from '../k4-tables.js';
import { AGENT_FACTS, LIABILITY_LIMITS } from '../liability/views.js';
import { CONFIRM_REASONS, REOPEN_REASONS, REVERSAL_REASONS } from '../liability/service.js';
import { EVALUATION, PROPOSALS, aCase, confirmed, note, recovered, started } from './helpers/liability-case.js';

globalThis.React = React;
const UI = '../../../../src/';
const { CODE_TEXT, errorText, HIJACK_NOTE } = await import(`${UI}components/kya/kyaFormat.js`);
const F = await import(`${UI}components/kya/liabilityFormat.js`);
const { default: KyaLiability } = await import(`${UI}pages/kya/KyaLiability.jsx`);
const { default: LiabilitySummary } = await import(`${UI}components/kya/LiabilitySummary.jsx`);
const { default: LiabilityTable } = await import(`${UI}components/kya/LiabilityTable.jsx`);
const { CaseFacts } = await import(`${UI}components/kya/LiabilityDetail.jsx`);
const { default: LiabilityActions, ConfirmText, RecoverText, ReverseText } = await import(`${UI}components/kya/LiabilityActions.jsx`);
const { EvaluationBody } = await import(`${UI}components/kya/LiabilityEvaluation.jsx`);

const read = (rel) => readFileSync(new URL(`${UI}${rel}`, import.meta.url), 'utf8');
const html = (component, props) => renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(component, props)));
const text = (component, props) => html(component, props).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
afterEach(() => vi.unstubAllGlobals());

const isSentence = (t) => typeof t === 'string' && t.length > 8 && !/[a-z]_[a-z]/.test(t);

describe('everything has words', () => {
  it('every code the API or the verdict catalogue has', () => {
    for (const code of [...KYA_CODES, ...INVALID_CODES, ...UNVERIFIED_CODES, ...INFO_CODES, 'held_out_report_missing', 'held_out_report_unreadable']) expect([code, isSentence(CODE_TEXT[code])]).toEqual([code, true]);
  });
  it('every party, nobody included; every rule; every status; every flag', () => {
    expect(F.PARTIES).toEqual(LIABILITY_PARTIES);
    for (const p of [...LIABILITY_PARTIES, null]) expect(F.partyText(p)).toMatch(/^(the account holder|the agent's operator|the platform|nobody)$/);
    for (const { rule: r } of LIABILITY_RULES.rules) expect([r, isSentence(F.RULE_TEXT[r])]).toEqual([r, true]);
    expect(Object.keys(F.RULE_TEXT).sort()).toEqual([...new Set(LIABILITY_RULES.rules.map(r => r.rule))].sort());
    for (const s of LIABILITY_STATUSES) { expect(F.STATUS_TEXT[s]).toBeTruthy(); expect(F.LIABILITY_STATUS_CLASS[s]).toBeTruthy(); }
  });
  it('every fact and value a rule looks at, every agent fact, every step of the history', () => {
    for (const { when } of LIABILITY_RULES.rules) for (const [fact, values] of Object.entries(when)) for (const value of values) expect([fact, value, F.findingFact({ fact, value })]).toEqual([fact, value, expect.not.stringMatching(/_|undefined/)]);
    for (const kind of AGENT_FACTS) { expect(F.agentFact({ kind, value: null })).toMatch(/not available/); expect(F.agentFact({ kind, value: null })).not.toMatch(/_/); }
    const service = readFileSync(new URL('../liability/service.js', import.meta.url), 'utf8');
    const steps = ['proposed', 'proposal_changed', 'first_approval', 'confirmed', 'recovery_started', 'recovery_resumed', 'recovered', 'reversal_started', 'reversed', 'reopened', 'attention', 'attention_cleared'];
    for (const s of steps) { expect(service).toContain(`'${s}'`); expect(F.historyText({ action: s, by: 'system', at: '2026-12-24T12:00:00.000Z' })).not.toMatch(/_/); }
    const written = [...service.matchAll(/(?:_save\(.*?|action: )'([a-z_]+)'/g)].map(m => m[1]).filter(a => !['pending', 'posted', 'abandoned', 'proposed', 'recovered', 'reversed', 'confirmed', 'system'].includes(a));
    expect(written.filter(a => !steps.includes(a))).toEqual([]);
  });
  it('the reasons are the backend lists', () => {
    expect([F.CONFIRM_REASON_FITS, F.CONFIRM_REASON_OVERRIDE]).toEqual(CONFIRM_REASONS);
    expect(Object.keys(F.REVERSAL_REASON_TEXT)).toEqual([...REVERSAL_REASONS]); expect(Object.keys(F.REOPEN_REASON_TEXT)).toEqual([...REOPEN_REASONS]);
  });
  it('a missing migration 033 is named and is not 030', () => {
    expect(errorText({ message: 'migration_033_missing', migrationRequired: true, status: 503 })).toMatch(/migration 033/);
    expect(errorText({ message: 'liability_off:disabled_by_env', status: 503 })).toMatch(/^Liability is off\..*\(liability_off:disabled_by_env\)/);
  });
});

describe('who may do what, before the click', () => {
  it('one reviewer for the suggested operator, two for the account holder, for another party and for a reopened case, each with why', () => {
    expect(F.approvalsFor(aCase(), 'operator')).toEqual({ people: 1, why: [] });
    expect(F.approvalsFor(aCase('principal'), 'principal')).toMatchObject({ people: 2, why: [expect.stringMatching(/account holder/)] });
    expect(F.approvalsFor(aCase('principal', { twoReviewersFor: [] }), 'principal').people).toBe(1);   // the switch decides, not the page
    expect(F.approvalsFor(aCase(), 'platform')).toMatchObject({ people: 2, why: [expect.stringMatching(/not what the rules suggest/)] });
    expect(F.approvalsFor(aCase('operator', { reopened: true }), 'operator')).toMatchObject({ people: 2, why: [expect.stringMatching(/reopened/)] });
    expect(F.approvalsFor(aCase('nobody'), 'operator').people).toBe(2);
  });
  it('the first approval is named, with what is still missing and what another choice would do to it', () => {
    const c = aCase('principal', { pendingApproval: { party: 'principal', reviewerId: 'ana', reasonCode: 'evidence_reviewed', at: '2026-12-24T12:30:00.000Z' } });
    const t = text(LiabilityActions, { c, running: null, onAction: () => {} });
    expect(t).toMatch(/First approval for the account holder by ana/); expect(t).toMatch(/Still missing: a second, different reviewer/);
    expect(F.confirmSteps(c, 'principal')).toMatch(/not ana/); expect(F.confirmSteps(c, 'operator')).toMatch(/replaces the first approval of ana/);
  });
  it('a confirmed operator: who confirmed, who may recover, how many people that makes', () => {
    const t = text(LiabilityActions, { c: confirmed(), running: null, onAction: () => {} });
    expect(t).toMatch(/not ana/); expect(t).toMatch(/two people/i);
    const three = confirmed('operator', { confirmed: { party: 'operator', override: true, reviewerId: 'ben', firstReviewerId: 'ana', reasonCode: 'override_documented', at: '2026-12-24T13:00:00.000Z' } });
    expect(text(LiabilityActions, { c: three, running: null, onAction: () => {} })).toMatch(/not ana or ben.*three people/is);
    expect(text(LiabilityActions, { c: recovered(), running: null, onAction: () => {} })).toMatch(/not ben/);
    const adopted = recovered(); adopted.recovery.completedBy = 'system'; expect(text(LiabilityActions, { c: adopted, running: null, onAction: () => {} })).not.toMatch(/system/);
  });
  it('why a recovery is refused stands beside a disabled button', () => {
    const blocks = (over) => F.recoverBlocks(confirmed('operator', over)).join(' ');
    expect(F.recoverBlocks(confirmed())).toEqual([]);
    expect(blocks({ reserve: { balanceCents: 4999 } })).toBe('');   // exactly the loss is enough
    expect(blocks({ reserve: { balanceCents: 100 } })).toMatch(/1\.00 USD.*49\.99 USD/);
    expect(blocks({ reserve: { balanceCents: null } })).toMatch(/cannot be read/); expect(blocks({ reserve: { balanceCents: null } })).not.toMatch(/0\.00/);
    expect(blocks({ evidence: 'changed' })).toMatch(/evidence changed after the confirmation/);
    expect(blocks({ dispute: null })).toMatch(/not found/);
    for (const d of [{ state: 'submitted' }, { settled: false }, { attention: 'x' }, { loss: null }, { loss: { amountCents: 4999, posted: false } }, { loss: { amountCents: 1, posted: true } }, { currency: 'EUR' }]) expect([d, blocks({ dispute: { ...aCase().dispute, ...d } })]).toEqual([d, expect.stringMatching(/no settled loss/)]);
    expect(F.recoverBlocks(confirmed('platform')).join()).toMatch(/only a loss confirmed for the operator/i);
    const h = html(LiabilityActions, { c: confirmed('operator', { reserve: { balanceCents: 1 } }), running: null, onAction: () => {} });
    expect(h).toMatch(/<button[^>]*aria-label="Recover[^>]*disabled=""/); expect(h).not.toMatch(/<button[^>]*aria-label="Reopen[^>]*disabled=""/);
  });
  it('a started recovery is never called done; nothing is held against it only when its debit is in the ledger', () => {
    const half = started({ debitPosted: true, reserve: { balanceCents: 0 }, attention: 'recovery_half_posted', attentionCodes: ['recovery_half_posted'] });
    for (const c of [half, { ...half, dispute: null, evidence: 'changed' }]) expect(F.recoverBlocks(c)).toEqual([]);
    const t = text(CaseFacts, { c: half, evaluation: EVALUATION }); expect(t).toMatch(/started, not finished/); expect(t).toContain(CODE_TEXT.recovery_half_posted); expect(t).not.toMatch(/was taken from the reserve/);
  });
  it('a started recovery without its debit is refused for everything a new one is, and for a loss of another amount', () => {
    const blocks = (over) => F.recoverBlocks(started({ debitPosted: false, ...over })).join(' ');
    expect(blocks({})).toBe('');
    expect(blocks({ reserve: { balanceCents: 1 } })).toMatch(/whole loss or nothing/); expect(blocks({ evidence: 'changed' })).toContain(CODE_TEXT.inputs_changed);
    expect(blocks({ dispute: null })).toMatch(/not found/); expect(blocks({ dispute: { ...aCase().dispute, state: 'won' } })).toMatch(/no settled loss/);
    expect(blocks({ dispute: { ...aCase().dispute, amountCents: 100, loss: { amountCents: 100, posted: true } } })).toContain(CODE_TEXT.recovery_amount_changed);
  });
  it('when the ledger could not be read it says so, for a started recovery only, and hides no other reason', () => {
    for (const balanceCents of [1, 10000, null]) expect(F.recoverBlocks(started({ debitPosted: null, reserve: { balanceCents } }))).toEqual([F.DEBIT_UNREAD_TEXT]);   // no sum with a reserve that may be debited already
    expect(F.DEBIT_UNREAD_TEXT).toMatch(/^Whether money has left could not be read/);
    expect(F.recoverBlocks(started({ debitPosted: null, evidence: 'changed' }))).toEqual([F.DEBIT_UNREAD_TEXT, CODE_TEXT.inputs_changed]);
    expect(F.recoverBlocks(confirmed('operator', { debitPosted: false }))).toEqual([]);
  });
  it('a recovery that was given up is a new one again, unless its debit is in the ledger', () => {
    const recovery = { ...recovered().recovery, status: 'abandoned', completedBy: null, entryIds: [] };
    const blocks = (party, over) => F.recoverBlocks(confirmed(party, { recovery, debitPosted: false, ...over })).join();
    expect(blocks('platform')).toMatch(/only a loss confirmed for the operator/i); expect(blocks('operator', { reserve: { balanceCents: 1 } })).toMatch(/whole loss or nothing/);
    const flagged = { attention: 'recovery_posting_unexpected', attentionCodes: ['recovery_posting_unexpected'] };
    expect(blocks('platform', { ...flagged, debitPosted: true })).toBe('');
    for (const debitPosted of [false, null]) { expect(blocks('operator', { ...flagged, debitPosted })).toContain(CODE_TEXT.recovery_posting_unexpected); expect(blocks('platform', { ...flagged, debitPosted })).toMatch(/only a loss confirmed/i); }
  });
  it('a late posting of a recovery that was given up: named with its operator and state, and it stops a recovery until its debit is dealt with', () => {
    const late = { attention: 'earlier_recovery_posted', attentionCodes: ['earlier_recovery_posted'] }; const entry = { seq: 1, operatorId: 'KOP-BBBBBBBBBBBBBBBB', amountCents: 4999, outcome: 'abandoned' };
    expect(F.recoverBlocks(confirmed('operator', late))).toEqual([CODE_TEXT.earlier_recovery_posted]); expect(F.recoverBlocks(started({ ...late, debitPosted: true }))).toEqual([]);
    const show = (e) => text(CaseFacts, { c: recovered({ ...late, recovery: { ...recovered().recovery, seq: 2, earlier: [e] } }), evaluation: EVALUATION });
    expect(show({ ...entry, late: 'taken' })).toMatch(/Earlier recovery 1: 49\.99 USD.*given up, but it reached the ledger later.*KOP-BBBBBBBBBBBBBBBB.*not been given back/s); expect(show({ ...entry, late: 'taken' })).toContain(CODE_TEXT.earlier_recovery_posted);
    expect(show({ ...entry, late: 'given_back' })).toMatch(/reached the ledger later.*given back since/s); expect(show({ ...entry, late: null })).toMatch(/given up, not taken/); expect(show({ ...entry, outcome: 'reversed', late: null })).toMatch(/taken and given back/);
  });
  it('N1: without its dispute a reopened case can be confirmed when the debit of its recovery is in the ledger, and only then', () => {
    const c = (over) => aCase('operator', { reopened: true, dispute: null, evidence: 'not_read', recovery: { ...recovered().recovery, status: 'abandoned' }, debitPosted: true, ...over });
    expect(F.confirmBlocks(c())).toEqual([]); for (const over of [{ debitPosted: false }, { debitPosted: null }, { reopened: false }]) expect(F.confirmBlocks(c(over)).join()).toMatch(/not found/);
    expect(F.confirmBlocks(c({ dispute: aCase().dispute })).join()).toMatch(/could not be read/);
  });
  it('a loss that is not the confirmed amount is refused before the click', () => {
    const c = (lossCents) => confirmed('operator', { confirmed: { ...confirmed().confirmed, lossCents } });
    expect(F.recoverBlocks(c(4999))).toEqual([]); expect(F.recoverBlocks(c(null))).toEqual([]); expect(F.recoverBlocks(c(5000))).toEqual([CODE_TEXT.recovery_amount_changed]);
  });
  it('an approval dated in the future is shown and said not to count', () => {
    const t = text(LiabilityActions, { c: aCase('principal', { futureApproval: { party: 'principal', reviewerId: 'ana', reasonCode: 'evidence_reviewed', at: '2026-12-24T12:30:00.000Z' } }), running: null, onAction: () => {} });
    expect(t).toMatch(/by ana.*dated in the future.*does not count/s); expect(t).not.toMatch(/Still missing/);
  });
  it('why a confirmation would be refused stands beside it; changed evidence is said, but the click is how it is read again', () => {
    const t = (over) => text(LiabilityActions, { c: aCase('operator', over), running: null, onAction: () => {} }); const off = (over) => /<button[^>]*aria-label="Confirm: case[^>]*disabled=""/.test(html(LiabilityActions, { c: aCase('operator', over), running: null, onAction: () => {} }));
    expect(t({ dispute: null, evidence: 'not_read' })).toMatch(/Not possible now: .*dispute.*not found/); expect(off({ dispute: null, evidence: 'not_read' })).toBe(true);
    expect(t({ evidence: 'not_read' })).toMatch(/Not possible now: .*evidence.*could not be read/i); expect(off({ evidence: 'not_read' })).toBe(true);
    expect(t({ evidence: 'changed' })).toMatch(/will not be recorded/); expect(off({ evidence: 'changed' })).toBe(false); expect(t({})).not.toMatch(/Not possible now|will not be recorded/); expect(off({})).toBe(false);
    expect(F.recoverBlocks(confirmed('operator', { evidence: 'not_read' })).join()).toMatch(/evidence.*could not be read/i);
  });
  it('before the operator is confirmed it says who a recovery will need', () => {
    expect(F.confirmSteps(aCase(), 'operator')).toMatch(/recovery then needs a second person/); expect(F.confirmSteps(aCase('nobody'), 'operator')).toMatch(/recovery then needs a third person/); expect(F.confirmSteps(aCase('principal'), 'principal')).not.toMatch(/recovery/);
  });
  it('while a request runs every button and field is disabled', () => {
    for (const c of [aCase(), confirmed(), recovered()]) { const h = html(LiabilityActions, { c, running: 'Confirm', onAction: () => {} }); expect([...h.matchAll(/<(?:button|select|input)\b[^>]*>/g)].every(m => / disabled=""/.test(m[0]))).toBe(true); }
  });
  it('no party is chosen in advance, and the choice names what the rules suggest', () => {
    const h = html(LiabilityActions, { c: aCase('principal'), running: null, onAction: () => {} });
    expect(h).toMatch(/<option value=""[^>]*>Choose a party…/); expect(h).toMatch(/the account holder \(suggested\)/);
    expect(html(LiabilityActions, { c: aCase('nobody'), running: null, onAction: () => {} })).not.toMatch(/\(suggested\)/);
  });
  it('an operator that the records do not name cannot be chosen', () => expect(html(LiabilityActions, { c: aCase('nobody', { operatorId: null, reserve: null }), running: null, onAction: () => {} })).not.toMatch(/<option value="operator"/));
});

describe('honest at the point of decision', () => {
  const COUNTS = () => [`${EVALUATION.principal.victims.count} of ${EVALUATION.principal.victims.of}`, `${EVALUATION.principal.ordinary.count} of ${EVALUATION.principal.ordinary.of}`];
  it('beside a suggested account holder: victim and liar look the same, with both counts; the detector; nobody when records are missing', () => {
    for (const t of [text(CaseFacts, { c: aCase('principal'), evaluation: EVALUATION }), text(ConfirmText, { c: aCase('principal'), party: 'principal', evaluation: EVALUATION }), text(LiabilityTable, { rows: [aCase('principal')], disputesRead: true, openId: null, onOpen: () => {}, evaluation: EVALUATION })]) {
      for (const n of COUNTS()) expect(t).toContain(n);
      expect(t).toMatch(/cannot tell a real victim from somebody who is not telling the truth/); expect(t).toContain(HIJACK_NOTE); expect(t).toMatch(/missing, late or contradict/);
    }
    expect(text(LiabilityTable, { rows: [aCase()], disputesRead: true, openId: null, onOpen: () => {}, evaluation: EVALUATION })).not.toContain(COUNTS()[0]);
  });
  it('without the report it says that the counts are not available, and still warns', () => {
    for (const evaluation of [null, { available: false, reason: 'held_out_report_missing' }]) expect(text(CaseFacts, { c: aCase('principal'), evaluation })).toMatch(/not available.*no proof that the account holder is not a victim/is);
  });
  it('says to which rules the counts belong, beside every suggestion and in the result', () => {
    for (const t of [text(CaseFacts, { c: aCase('principal'), evaluation: EVALUATION }), text(LiabilityTable, { rows: [aCase('principal')], disputesRead: true, openId: null, onOpen: () => {}, evaluation: EVALUATION })]) expect(t).toContain(`counted with rules ${EVALUATION.report.inputs.rules}`);
    expect(text(CaseFacts, { c: aCase('principal'), evaluation: EVALUATION })).not.toMatch(/another version of the rules/);
  });
  it('U34: no fault found is no suggestion against the account holder, and the result says why the rules stopped', () => {
    const t = text(CaseFacts, { c: aCase('noFault'), evaluation: EVALUATION });
    expect(t).toContain(F.NO_PARTY_TEXT); expect(t).toMatch(/no fault of the agent's operator or of the platform was found/i); expect(t).not.toMatch(/Suggested: the account holder/);
    const chosen = text(ConfirmText, { c: aCase('noFault'), party: 'principal', evaluation: EVALUATION });
    expect(chosen).toMatch(/cannot tell a real victim/); expect(chosen).not.toMatch(/made this suggestion/);
    expect(F.approvalsFor(aCase('noFault'), 'principal').people).toBe(2); expect(F.confirmReason(aCase('noFault'), 'principal')).toBe(F.CONFIRM_REASON_OVERRIDE);
    expect(EVALUATION.report.inputs.rules).toBe(F.LAST_RULES_NAMING_HOLDER); expect(text(EvaluationBody, { evaluation: EVALUATION })).toContain(F.NOT_SUGGESTED_TEXT);
  });
  it('counts of other rules are marked as such', () => expect(text(CaseFacts, { c: aCase('principal', { proposal: { ...aCase('principal').proposal, version: 'kya-liability-v9' } }), evaluation: EVALUATION })).toMatch(/measured with another version of the rules/));
  it('a suggestion is never a verdict: "suggested" before a confirmation, a name after it', () => {
    for (const who of Object.keys(PROPOSALS)) { const t = text(CaseFacts, { c: aCase(who), evaluation: EVALUATION }) + text(LiabilityTable, { rows: [aCase(who)], disputesRead: true, openId: null, onOpen: () => {}, evaluation: EVALUATION }); expect(t).toMatch(/suggest/i); expect(t).not.toMatch(/\bliable\b/i); expect(t.replaceAll(F.NO_PARTY_TEXT, '')).not.toMatch(/is responsible/); }
    expect(text(CaseFacts, { c: confirmed(), evaluation: EVALUATION })).toMatch(/Confirmed: the agent's operator.*by ana/s);
  });
  it('nobody suggested, a policy choice, an open race and the reputation are said in words', () => {
    expect(F.NO_PARTY_TEXT).toBe('The evidence does not settle who is responsible. Choose a party; a second reviewer must agree.');
    expect(text(CaseFacts, { c: aCase('nobody'), evaluation: EVALUATION })).toContain(F.NO_PARTY_TEXT);
    for (const t of [text(CaseFacts, { c: aCase('platform'), evaluation: EVALUATION }), text(LiabilityTable, { rows: [aCase('platform')], disputesRead: true, openId: null, onOpen: () => {}, evaluation: EVALUATION })]) expect(t).toMatch(/policy choice/);
    expect(text(CaseFacts, { c: aCase('nobody', { proposal: { ...aCase('nobody').proposal, rule: 'evidence_inconsistent', unknown: [note('total_at_refusal_not_known')] } }), evaluation: EVALUATION })).toMatch(/do not show which came first.*left open.*is not known/is);
    expect(text(CaseFacts, { c: aCase(), evaluation: EVALUATION })).toMatch(/lowers the reputation of its operator whoever caused it/);
  });
  it('the agent facts: eight, what is not known says so, and a fitting signature says nothing about manipulation', () => {
    const c = aCase('principal', { agentFacts: [['agent_signature', 'verified'], ['mandate_signature', 'valid'], ['mandate_scope', 'in_scope'], ['agent_key', 'good'], ['mandate_cap', 100], ['mandate_expiry', '2027-01-15'], ['agent_requests', null], ['charged_account', 'different']].map(([kind, value]) => ({ kind, value })) });
    const t = text(CaseFacts, { c, evaluation: EVALUATION }); expect(t).toMatch(/100\.00 USD/); expect(t).toMatch(/not available/); expect(t).toMatch(/not the account of the mandate/i); expect(t).toMatch(/say nothing about manipulation/);
    expect(text(CaseFacts, { c: aCase('operator', { agentFacts: null }), evaluation: EVALUATION })).toMatch(/could not be read/);
  });
  it('changed evidence: what the rules say now stands beside what the case rests on, and the decision stays', () => {
    const present = { party: null, rule: 'hijack_suspected', version: 'v', codes: [], text: 'NEW TEXT', facts: [], unknown: [note('payment_outcome_not_seen')], limits: [note('manipulation_trace_found')] };
    const t = text(CaseFacts, { c: confirmed('operator', { evidence: 'changed', present }), evaluation: EVALUATION });
    expect(t).toMatch(/On the evidence as it is now.*changes nothing that a person decided.*Would suggest nobody\. NEW TEXT.*steered this purchase.*Confirmed: the agent's operator/is);
    expect(text(CaseFacts, { c: confirmed('operator', { present: null }), evaluation: EVALUATION })).not.toMatch(/as it is now/);
  });
  it('a later page check that is still open is said beside the suggestion', () => {
    const show = (laterCheckOpen) => text(CaseFacts, { c: aCase('nobody', { laterCheckOpen }), evaluation: EVALUATION });
    expect(show(true)).toMatch(/later page check of this purchase has not been made yet/); for (const v of [false, null, undefined]) expect(show(v)).not.toMatch(/not been made yet/);
  });
  it('money states are said as they are', () => {
    const show = (over) => text(CaseFacts, { c: recovered(over), evaluation: EVALUATION });
    expect(show({ reserve: { balanceCents: null } })).toMatch(/Reserve.*cannot be read \(this is not 0\)/); expect(show({ reserve: { balanceCents: -500 } })).toMatch(/-5\.00 USD.*below zero/s);
    expect(show({ evidence: 'changed' })).toMatch(/evidence has changed since/i); expect(show({ evidence: 'not_read' })).toMatch(/could not be compared/i);
    expect(show({ dispute: null })).toMatch(/dispute could not be found/i);
    const half = recovered(); half.recovery.reversal = { status: 'pending', reviewerId: 'caz', reasonCode: 'appeal_upheld' }; expect(text(CaseFacts, { c: half, evaluation: EVALUATION })).toMatch(/reversal of 49\.99 USD was started by caz, but it is not finished/);
    for (const code of ['recovery_basis_gone', 'reserve_negative', 'recovery_amount_changed', 'recovery_posting_unexpected', 'recovery_posting_missing', 'reversal_half_posted']) expect(show({ attention: code, attentionCodes: [code] })).toContain(CODE_TEXT[code]);
    const changed = { attention: 'inputs_changed', attentionCodes: ['inputs_changed'] }; const taken = /money was already taken; reverse the recovery if it was wrong/;
    for (const t of [show(changed), text(LiabilityTable, { rows: [recovered(changed)], disputesRead: true, openId: null, onOpen: () => {}, evaluation: EVALUATION })]) { expect(t).toMatch(taken); expect(t).not.toMatch(/reopen the case/); }
    expect(text(CaseFacts, { c: confirmed('operator', changed), evaluation: EVALUATION })).toContain(CODE_TEXT.inputs_changed);
  });
  it('the recovery dialog always names the amount, the operator and what the reserve holds now and afterwards', () => {
    const t = text(RecoverText, { c: confirmed() }); for (const x of ['Take 49.99 USD', 'KOP-AAAAAAAAAAAAAAAA', '100.00 USD now', '50.01 USD afterwards']) expect(t).toContain(x);
    const again = text(RecoverText, { c: started({ debitPosted: false }) }); for (const x of ['Take 49.99 USD', '100.00 USD now', '50.01 USD afterwards']) expect(again).toContain(x); expect(again).toMatch(/started before.*checked again/s);
    const landed = text(RecoverText, { c: started({ debitPosted: true, dispute: { ...aCase().dispute, loss: { amountCents: 1, posted: true } }, reserve: { balanceCents: 5001 } }) });
    expect(landed).toMatch(/Finish the recovery of 49\.99 USD/); expect(landed).toMatch(/holds 50\.01 USD now and stays at that/); expect(landed).not.toMatch(/afterwards/);
    for (const debitPosted of [true, false]) expect(text(RecoverText, { c: started({ debitPosted, reserve: { balanceCents: null } }) })).toMatch(/cannot be read/);
  });
  it('a recovery that is finished or given back names the operator it was taken from, also when the case names another one now', () => {
    const other = 'KOP-BBBBBBBBBBBBBBBB'; const c = started({ debitPosted: true }); c.recovery.operatorId = other;
    const t = text(RecoverText, { c }); expect(t).toContain(other); expect(t).not.toContain('KOP-AAAAAAAAAAAAAAAA'); expect(t).not.toContain('100.00 USD'); expect(t).toMatch(/not shown here/);
    const back = recovered(); back.recovery.operatorId = other; expect(text(ReverseText, { c: back })).toMatch(/49\.99 USD back to the reserve of operator KOP-B/);
  });
});

describe('summary, list and answers', () => {
  const SUMMARY = { disputes: 9, cases: { total: 8, simulated: 8, proposed: 4, confirmed: 2, recovered: 1, reversed: 1 }, attention: 3, waitingForSecondReviewer: 2, reservesBelowZero: { operators: 1, cases: 2 }, grossCents: 500000, recoveredCents: 4999, reversedCents: 1000, netCents: 496001, byParty: {}, byProposedParty: { principal: { cases: 3, lossCents: 100 }, nobody: { cases: 5, lossCents: 200 } }, byRule: {}, limits: LIABILITY_LIMITS };
  it('gross, taken, given back and net; waiting, second reviewer, flagged; reserves below zero', () => {
    const t = text(LiabilitySummary, { data: SUMMARY }); expect(t).toMatch(/Taken from reserves.*Finished recoveries, and late postings of recoveries that had been given up\./);
    for (const n of ['5,000.00 USD', '49.99 USD', '10.00 USD', '4,960.01 USD', 'Waiting for a confirmation 4', 'Waiting for a second reviewer 2', 'Flagged 3']) expect(t).toContain(n);
    expect(t).toMatch(/1 operator.*below zero/); for (const l of LIABILITY_LIMITS) expect(t).toContain(l.text);
  });
  it('the sum of suggestions carries the note when it names the account holder', () => {
    expect(text(LiabilitySummary, { data: SUMMARY, evaluation: EVALUATION })).toContain(EVALUATION.principal.text); expect(text(LiabilitySummary, { data: SUMMARY })).toContain(F.NO_COUNTS_TEXT);
    expect(text(LiabilitySummary, { data: { ...SUMMARY, byProposedParty: { operator: { cases: 1, lossCents: 1 } } }, evaluation: EVALUATION })).not.toContain(EVALUATION.principal.text);
  });
  it('the list: suggested and confirmed apart, flags in words; an unread dispute is not an empty one', () => {
    const table = (rows, disputesRead = true) => text(LiabilityTable, { rows, disputesRead, openId: null, onOpen: () => {}, evaluation: EVALUATION });
    expect(table([confirmed('platform', { attention: 'inputs_changed' })])).toMatch(/lost 49\.99 USD.*the agent's operator.*the platform.*confirmed.*evidence changed after the confirmation/is);
    expect(table([aCase('operator', { dispute: null })], false)).toMatch(/not read/); expect(table([aCase('operator', { dispute: null })])).toMatch(/not found/);
    expect(table([])).toMatch(/No liability cases/);
  });
  it('answers say what happened, also when it was not what was asked', () => {
    expect(F.confirmResult('principal', { status: 'proposed', pendingSecondReview: true })).toMatch(/First approval recorded.*nothing is confirmed yet/i);
    expect(F.confirmResult('operator', { status: 'confirmed', pendingSecondReview: false })).toMatch(/Confirmed: the agent's operator/);
    expect(F.recoverResult({ status: 'recovered', amountCents: 4999 })).toMatch(/49\.99 USD/); expect(F.recoverResult({ status: 'exists', amountCents: 4999 })).toMatch(/already.*nothing was taken now/is);
    expect(F.reverseResult({ status: 'exists' })).toMatch(/already/); expect(F.depositResult({ status: 'exists', balanceCents: null })).toMatch(/already.*cannot be read/is); expect(F.depositResult({ status: 'posted', balanceCents: 500 })).toMatch(/5\.00 USD/);
  });
  it('a deposit: a plain amount and a reference, checked before it is sent, with the rule of the server', () => {
    expect(F.DEPOSIT_REF_RE.source).toBe(CLIENT_REF_RE.source);
    expect(F.parseDeposit('100.50', 'deposit-0001')).toEqual({ body: { amountUsd: 100.5, depositRef: 'deposit-0001' } });
    for (const [a, r] of [['', 'deposit-0001'], ['0', 'deposit-0001'], ['1.005', 'deposit-0001'], ['1e3', 'deposit-0001'], ['100000.01', 'deposit-0001'], ['-5', 'deposit-0001'], ['1,000', 'deposit-0001'], ['5', 'short']]) expect([a, r, F.parseDeposit(a, r).error]).toEqual([a, r, expect.any(String)]);
  });
  it('builds only the documented query', () => {
    expect(F.liabilityPath({ status: 'all', attention: false, cursor: null })).toBe('/liability?limit=50');
    expect(F.liabilityPath({ status: 'proposed', attention: true, cursor: '2026-12-24T12:00:00.000Z_KLB-A' })).toBe('/liability?limit=50&status=proposed&attention=true&cursor=2026-12-24T12%3A00%3A00.000Z_KLB-A');
  });
});

describe('the held-out result on the page', () => {
  it('harm first, with "nobody" beside it; fixed counts as counts; gain and harm in one table; every limit in full', () => {
    const t = text(EvaluationBody, { evaluation: EVALUATION }); const { harmful, assumedCredit, limits, disclosures } = EVALUATION.report;
    expect(t.indexOf('Real victims for whom the account holder was suggested')).toBeLessThan(t.indexOf('If an issuer gave credit'));
    const v = harmful.principalWronglyProposed.genuine_victim; expect(t).toContain(`${v.count} of ${v.of}`); expect(t).toContain(`${v.nobody.count} of ${v.nobody.of}`);
    const p = EVALUATION.principal.ordinary; const nobody = EVALUATION.report.proposals.endByVariant['friendly_fraud/plain'].nobody; expect(t).toMatch(new RegExp(`Ordinary friendly fraud for which the account holder was suggested ${p.count} of ${p.of} \\([^)]*\\) ${nobody.count} of ${nobody.of}`));
    expect(t).toMatch(/120 of 120 · fixed by the simulation, not a measured rate/); expect(t).not.toMatch(/120 of 120 \(100/);
    expect(t).toMatch(/won against friendly fraud.*won against real victims/is);
    expect(assumedCredit).toHaveLength(4);
    for (const { friendlyFraud: g, realVictims: h } of assumedCredit) expect(t).toContain(`${g.without.won} → ${g.with.won} of ${g.disputes} ${h.without.won} → ${h.with.won} of ${h.disputes}`);
    for (const l of [...limits, ...disclosures]) expect(t).toContain(l.replace(/\s+/g, ' ')); expect(t).not.toMatch(/accuracy/i);
  });
  it('not available is said', () => expect(text(EvaluationBody, { evaluation: { available: false, reason: 'held_out_report_missing' } })).toMatch(/not available.*not on this server/is));
});

describe('the page', () => {
  it('without the admin token it asks for it and reads nothing', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} }); const fetched = vi.fn(); vi.stubGlobal('fetch', fetched);
    expect(text(KyaLiability, {})).toMatch(/admin token/); expect(fetched).not.toHaveBeenCalled();
  });
  it('while it loads it shows no number', () => {
    vi.stubGlobal('localStorage', { getItem: (k) => (/reviewer/i.test(k) ? null : 'token'), setItem: () => {} }); const t = text(KyaLiability, {});
    expect(t).toMatch(/Loading/); expect(t).not.toMatch(/\d+\.\d\d USD/); expect(t).toMatch(/confirming, recovering, reversing, reopening/i);
  });
  it('is routed and in the sidebar; children only, requests through kyaApi, tokens only via the helpers', () => {
    expect(read('App.jsx')).toContain('<Route path="/kya/liability" element={<KyaLiability />} />'); expect(read('components/Layout.jsx')).toContain("{ name: 'KYA Liability', href: '/kya/liability' }");
    for (const f of ['pages/kya/KyaLiability.jsx', ...['LiabilitySummary', 'LiabilityTable', 'LiabilityDetail', 'LiabilityActions', 'LiabilityEvaluation', 'PrincipalNote', 'ReserveDepositForm'].map(n => `components/kya/${n}.jsx`), 'components/kya/liabilityFormat.js', 'components/kya/kyaCodes.js']) {
      const s = read(f); expect(s, f).not.toMatch(/dangerouslySetInnerHTML|innerHTML|localStorage|window\.confirm|console\.|fetch\(/); if (f.startsWith('pages/')) expect(s, f).not.toMatch(/className="[^"]*\bp-6\b/);
    }
  });
});
