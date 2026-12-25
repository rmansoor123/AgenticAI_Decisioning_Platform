// plan K4 Task 6, fix round 1: one dispute as it runs. What is asked of the server, what a refusal changes on the page, and that a dispute
// about an agent purchase never gets the free-text editor.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as React from 'react';
import { mount, stubServer, stubStorage, words } from '../../../__tests__/helpers/mini-dom.js';
import { GOOD, VALUES, viewOf } from './helpers/agent-dispute.js';

const { default: DisputeDetail } = await import('../../../../src/components/payments/disputes/DisputeDetail.jsx');
const { AGENT_VERDICT_TEXT, NO_FREE_TEXT, REASSEMBLE_TEXT, actionErrorText } = await import('../../../../src/components/payments/disputes/disputesFormat.js');
const BASE = '/api/payments/risk/disputes/PDS-aaaaaaaaaaaaaaaaaaaa';
let page; let server; let d; let post; let changed;
beforeEach(() => {
  stubStorage({ 'ts-admin-token': 'admin-t', 'ts-reviewer-token': 'reviewer-t' }); changed = 0; post = () => ({});
  server = stubServer((path, { method }) => (method === 'POST' ? post(path) : path === BASE ? d : new Error(`not expected: ${path}`)));
});
afterEach(async () => { await page?.unmount(); page = null; server.restore(); });
const open = async (view) => { d = view; page = await mount(React.createElement(DisputeDetail, { disputeId: d.disputeId, onChanged: () => { changed++; } })); };
const agent = (over = {}, values = {}) => viewOf({ ...VALUES, ...GOOD, ...values }, 'fraud', over).d;
const reads = () => server.calls.filter(c => c.method === 'GET').length;
const dialog = () => page.find('group')[0] ?? null;
const texts = () => page.root.all(n => n.localName === 'textarea' || (n.localName === 'input' && n.type !== 'checkbox')).map(n => n.localName);

describe('reassembling the evidence', () => {
  it('asks first, in a named group with the focus on Cancel; Cancel goes back to the button', async () => {
    await open(agent()); await page.click('Reassemble the evidence');
    expect(dialog().getAttribute('aria-label')).toBe('Confirm: Reassemble the evidence'); expect(words(dialog())).toContain(REASSEMBLE_TEXT); expect(document.activeElement).toBe(page.button('Cancel', dialog()));
    await page.click('Cancel', dialog()); expect(dialog()).toBeNull(); expect(document.activeElement).toBe(page.button('Reassemble the evidence')); expect(server.posts()).toEqual([]);
  });
  it('sends the packet version to its own route with both tokens, then reads the dispute again', async () => {
    await open(agent()); await page.click('Reassemble the evidence'); await page.click('Confirm', dialog());
    expect(server.posts()).toEqual([{ path: `${BASE}/evidence/reassemble`, method: 'POST', body: { packetVersion: 2 }, headers: { 'Content-Type': 'application/json', 'X-Safety-Admin-Token': 'admin-t', 'X-Safety-Reviewer-Token': 'reviewer-t' } }]);
    expect([reads(), changed, dialog()]).toEqual([2, 1, null]);
  });
});

it('while the evidence is being reassembled, neither button of the question can be used again', async () => {
  await open(agent()); await page.click('Reassemble the evidence'); let release; post = () => new Promise((r) => { release = () => r({}); });
  await page.click('Confirm', dialog()); for (const name of ['Confirm', 'Cancel']) expect(page.isOff(page.button(name, dialog()))).toBe(true); expect(server.posts()).toHaveLength(1);
  await page.act(release); expect(dialog()).toBeNull();
});

describe('a refusal', () => {
  it('agent facts that changed: the reason stays on the page while the dispute is read again', async () => {
    const view = agent(); view.evidence.packet.approvedBy = 'ana'; await open(view); await page.click('Submit to issuer'); post = () => ({ status: 409, error: 'agent_evidence_changed', codes: ['agent_key'] });
    d = agent({ adverseSeen: [{ kind: 'agent_key', value: 'compromised', at: '2026-12-21T12:00:00.000Z' }] }); await page.click('Confirm');
    expect(server.posts()).toMatchObject([{ path: `${BASE}/submit`, body: { packetVersion: 2 } }]); expect([reads(), changed]).toEqual([2, 0]);
    const said = page.find('alert').map(words).join(' '); expect(said).toContain(actionErrorText({ message: 'agent_evidence_changed', codes: ['agent_key'] })); expect(said).toMatch(/New facts speak against the purchase/);
    expect(page.isOff(page.button('Edit'))).toBe(true); expect(page.root.all(n => words(n) === 'Confirm')).toEqual([]);
  });
  it('another refusal is said and reads nothing again; the next success takes it away', async () => {
    await open(agent()); post = () => ({ status: 503, error: 'agent_evidence_unavailable' }); await page.click('Approve v2'); expect(words(page.find('alert')[0])).toBe(actionErrorText({ message: 'agent_evidence_unavailable' })); expect([reads(), changed]).toEqual([1, 0]);
    post = () => ({}); await page.click('Approve v2'); expect(page.find('alert')).toEqual([]); expect(reads()).toBe(2);
  });
  it('missing agent facts: only reassembling is left, never the free-text editor', async () => {
    await open(viewOf(VALUES).d); await page.click('Edit'); expect(texts().length).toBeGreaterThan(0); post = () => ({ status: 409, error: 'agent_evidence_missing' });
    await page.click(/^Save/); expect(texts()).toEqual([]); expect(page.isOff(page.button('Edit'))).toBe(true); expect(page.isOff(page.button('Approve v2'))).toBe(true); expect(page.isOff(page.button('Reassemble the evidence'))).toBe(false);
  });
});

describe('editing', () => {
  it('an agent dispute: approved sentences only, whatever its facts say; an ordinary one keeps its text fields', async () => {
    for (const view of [agent(), agent({}, { mandate_scope: 'out_of_scope' }), agent({}, { agent_key: null }), agent({ agentEvidence: 'unavailable' })]) { await open(view); await page.click('Edit'); expect(texts()).toEqual([]); expect(page.text()).toContain(NO_FREE_TEXT); await page.unmount(); page = null; }
    await open(viewOf(VALUES).d); await page.click('Edit'); expect(texts().length).toBeGreaterThan(0); expect(page.text()).not.toContain(NO_FREE_TEXT);
  });
  it('saves what is on screen, not what it started with', async () => {
    await open(agent()); await page.click('Edit'); const start = d.evidence.packet.sections.flatMap(s => s.claims).length; const box = page.root.all(n => n.localName === 'input' && n.checked)[0]; const gone = words(box.parentNode).match(/\[(F\d+)\]/)[1];
    await page.tick(box, false); await page.click(/^Save/); const { path, body } = server.posts()[0]; expect(path).toBe(`${BASE}/packet/edit`); expect(body.packetVersion).toBe(2);
    const cites = body.sections.flatMap(s => s.claims.flatMap(c => c.cites)); expect(cites).toHaveLength(start - 1); expect(cites).not.toContain(gone);
  });
  it('a packet the server would refuse cannot be saved, and it says why', async () => {
    await open(agent({}, { mandate_scope: 'out_of_scope' })); await page.click('Edit'); const adverse = page.root.all(n => n.localName === 'input' && /speaks against/.test(words(n.parentNode)))[0];
    expect(page.isOff(page.button(/^Save/))).toBe(false); await page.tick(adverse, false); expect(page.isOff(page.button(/^Save/))).toBe(true); expect(page.find('alert').map(words).join()).toMatch(/must also state what speaks against it/);
  });
});

it('the notes on the agent facts stand on an agent dispute only', async () => {
  await open(agent()); expect(words(page.find('note')[0])).toContain(AGENT_VERDICT_TEXT.supports); await page.unmount(); await open(viewOf(VALUES).d); expect(page.find('note')).toEqual([]);
});
