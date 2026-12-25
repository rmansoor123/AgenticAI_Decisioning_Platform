// Plan K4 Task 3: agent facts F14-F20 in representment: stated by the manual packet, checked in every claim, never part of the
// evidence strength, and never more than what is known (ruling U1).
import { describe, it, expect } from 'vitest';
import { checkPacket, manualPacket, evidenceStrength, agentEvidenceVerdict, sanitizePacket, AGENT_FACT_KINDS } from '../../../agents/core/payment-risk/representment.js';
import { buildFacts, buildAgentFacts } from '../disputes/evidence.js';
import { EVIDENCE_PHRASES, phrasesFor, EVIDENCE_WEIGHTS as weights } from '../disputes/evidence-config.js';
import { buildDraftPrompt } from '../disputes/drafter-prompt.js';

const phrases = phrasesFor([{ kind: 'agent_key' }]);
const checkout = { checkoutId: 'CHK-1', ts: '2026-12-20T10:00:00.000Z', accountCreatedAt: '2026-01-01T00:00:00.000Z', amount: 49.99, resaleClass: 'digital', billingCountry: 'US', cardCountry: 'US', issuer: { decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: false } };
const base = buildFacts({ checkout, prior: [], disputedIds: new Set(), refundedCents: 0 });
const GOOD = { agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: 1 };
const withAgent = (change = {}) => [...base, ...buildAgentFacts({ ...GOOD, ...change })];
const one = (text, cites, facts = withAgent()) => checkPacket({ sections: [{ heading: 'Evidence', claims: [{ text, cites }] }] }, facts, { phrases }).codes;
const id = Object.fromEntries(AGENT_FACT_KINDS.map((k, i) => [k, `F${14 + i}`]));

describe('agent facts in representment', () => {
  it('the manual packet states every agent fact and passes the check, for every value', () => {
    for (const change of [{}, { agent_signature: 'not_verified' }, { mandate_signature: 'invalid' }, { mandate_scope: 'out_of_scope' }, { agent_key: 'compromised' }, { agent_key: 'suspected' }, { mandate_cap: null, mandate_expiry: null }]) {
      const facts = withAgent(change); const packet = manualPacket(facts, 'fraud', { phrases });
      expect(checkPacket(packet, facts, { phrases }).codes).toEqual([]);
      expect(packet.sections.map(s => s.heading)).toContain('Agent authorization');
    }
  });
  it('without agent facts nothing changes: 13 facts, no agent section', () => {
    expect([...base, ...buildAgentFacts(null)]).toEqual(base);
    expect(manualPacket(base, 'fraud', { phrases: phrasesFor(base) }).sections.map(s => s.heading)).toEqual(['Cardholder authentication', 'Account history', 'Order']);
  });
  it('fails closed when agent facts are checked with the base phrase table', () => {
    expect(phrasesFor(base)).toBe(EVIDENCE_PHRASES);
    expect(() => manualPacket(withAgent(), 'fraud', { phrases: EVIDENCE_PHRASES })).toThrow('value_phrases_required');
    expect(() => checkPacket({ sections: [] }, withAgent(), { phrases: EVIDENCE_PHRASES })).toThrow('value_phrases_required');
  });
  it('agent facts never change the strength the simulated issuer uses', () => {
    const ids = (f) => f.map(x => x.id);
    for (const category of Object.keys(weights)) expect(evidenceStrength({ facts: withAgent(), citedIds: ids(withAgent()), category, weights })).toBe(evidenceStrength({ facts: base, citedIds: ids(base), category, weights }));
  });
  it.each([
    ['The purchase was within the mandate.', [id.mandate_scope], []],
    ['The purchase was within the mandate.', ['F12'], ['unsupported_mandate_claim']],
    ['The mandate limit was $100.00.', [id.mandate_cap], []],
    ['The mandate limit was $500.00.', [id.mandate_cap], ['invented_number']],
    ['The mandate allows this.', ['F12'], ['unsupported_mandate_claim']],
    ['The carrier has a delivery signature.', [id.mandate_signature], ['contradicts_fact', 'unsupported_delivery_claim']],
    ['Verified agent signature.', [id.agent_signature], []],
    ['The agent key was fine.', ['F12'], ['unsupported_agent_claim']],
    ['Mandate valid until: 2028-01-15.', [id.mandate_expiry], ['invented_number']],
    ['Verified agent signature, request KRQ-ABCDEFGHIJKLMNOP.', [id.agent_signature], ['identity_in_text']]
  ])('%s %j', (text, cites, codes) => { expect(one(text, cites)).toEqual(codes); });
  it('a value that is not the stored one contradicts the fact', () => { expect(one('The purchase was within the mandate.', [id.mandate_scope], withAgent({ mandate_scope: 'out_of_scope' }))).toContain('contradicts_fact'); });
  it('an unavailable agent fact cannot be cited', () => { expect(one('Verified agent signature.', [id.agent_signature], withAgent({ agent_signature: null }))).toContain('cites_unavailable_fact'); });
  it('verdict: supports needs all four; one failure contradicts; a gap is incomplete; an uncited fact does not count', () => {
    expect(agentEvidenceVerdict(withAgent())).toBe('supports');
    expect(agentEvidenceVerdict(withAgent({ mandate_scope: 'out_of_scope', agent_signature: null }))).toBe('contradicts');
    expect(agentEvidenceVerdict(withAgent({ agent_key: 'suspected' }))).toBe('incomplete');
    expect(agentEvidenceVerdict(withAgent(), ['F1'])).toBe('incomplete'); expect(agentEvidenceVerdict(base)).toBe('incomplete');
  });
  it('identifiers are redacted from stored drafts', () => {
    const out = JSON.stringify(sanitizePacket({ sections: [{ heading: 'x', claims: [{ text: 'KMD-ABCDEFGHIJKLMNOP kpr_abcdefghijklmnopabcdefghijklmnop KOP-ABCDEFGHIJKLMNOP', cites: ['F14'] }] }] }));
    expect(out).not.toMatch(/KMD-|kpr_|KOP-/);
  });
  it.each(['KOP', 'KAG', 'KKY', 'KPC', 'KMD', 'KRQ', 'KRS', 'KEV', 'KVR', 'KAC', 'KPG', 'KBV', 'KFM', 'KRE', 'KLB', 'KLG', 'KSIM'])('%s- identifiers are refused in a claim and redacted', (p) => {
    const text = `Order amount: $49.99, ${p}-ABCDEFGHIJKLMNOP.`;
    expect(one(text, ['F12'])).toContain('identity_in_text'); expect(one(text, ['F12'], base)).toContain('identity_in_text');
    expect(JSON.stringify(sanitizePacket({ sections: [{ heading: 'x', claims: [{ text, cites: ['F12'] }] }] }))).not.toMatch(/ABCDEFGH/);
  });
  it.each(['kpr', 'kln', 'krg', 'kdm', 'knc', 'kip', 'kkh', 'krv', 'kin', 'kdv', 'kds', 'kir', 'kpm', 'kcp'])('%s_ hashes are refused in a claim and redacted', (p) => {
    const text = `Order amount: $49.99, ${p}_abcdefghijklmnop.`;
    expect(one(text, ['F12'])).toContain('identity_in_text');
    expect(JSON.stringify(sanitizePacket({ sections: [{ heading: 'x', claims: [{ text, cites: ['F12'] }] }] }))).not.toMatch(/abcdefgh/);
  });
  it('a value outside the vocabulary is unavailable, so nothing the port adds reaches the packet or the prompt', () => {
    const facts = withAgent({ agent_signature: 'KRQ-ABCDEFGHIJKLMNOP', mandate_scope: { id: 'KMD-A' }, agent_key: 'toString', mandate_cap: '100', mandate_expiry: '2027-01-15T00:00:00Z', agent_requests: 1.5, extra: 'KOP-A' });
    expect(facts.slice(13).map(f => [f.kind, f.value, f.available])).toEqual(AGENT_FACT_KINDS.map(k => [k, k === 'mandate_signature' ? 'valid' : null, k === 'mandate_signature']));
    expect(JSON.stringify(buildDraftPrompt({ category: 'fraud', facts }))).not.toMatch(/KRQ-|KMD-|KOP-/);
  });
});

// Ruling U1: the facts show what the mandate allowed. They do not show that the account holder authorised this purchase.
describe('no claim that the account holder authorised the purchase', () => {
  const cites = [id.mandate_signature, id.mandate_scope];
  const allowed = "The mandate carries the account holder's valid signature and the purchase was within the mandate";
  it.each([
    'the account holder authorised this purchase', 'the cardholder authorized it', 'the purchase was authorized', 'this was not an unauthorised purchase', 'the account holder gave consent',
    'the account holder approved the purchase', 'the account-holder has clearly agreed to it', 'it was approved by the account holder', 'it was confirmed by the customer', 'the account holder made this purchase', 'the customer placed the order'
  ])('refused with every agent fact in favour: %s', (text) => {
    expect(one(`${allowed}.`, cites)).toEqual([]);
    expect(one(`${allowed}: ${text}.`, cites)).toEqual(['unsupported_authorization_claim']);
  });
  it('refused in a heading; the template heading names the agent and stays', () => {
    const codes = (heading) => checkPacket({ sections: [{ heading, claims: [{ text: `${allowed}.`, cites }] }] }, withAgent(), { phrases }).codes;
    expect(codes('Authorized by the account holder')).toEqual(['unsupported_authorization_claim']);
    expect(codes('Agent authorization')).toEqual([]);
  });
  it('ordinary history claims stay possible', () => expect(one('The account holder has 0 earlier approved orders from the same device.', ['F5'])).toEqual([]));
  it('a dispute without agent facts is judged as before', () => {
    const ordinary = (text) => checkPacket({ sections: [{ heading: 'Order', claims: [{ text, cites: ['F12'] }] }] }, base, { phrases: EVIDENCE_PHRASES }).codes;
    expect(ordinary('The account holder authorised the order under a mandate.')).toEqual([]);
  });
});

describe('the drafter prompt', () => {
  it('names the agent section, phrases, topics and the limit only when agent facts exist', () => {
    const p = buildDraftPrompt({ category: 'fraud', facts: withAgent() });
    const plain = buildDraftPrompt({ category: 'fraud', facts: base });
    expect(JSON.parse(p.user).sections[1]).toEqual({ heading: 'Agent authorization', factKinds: [...AGENT_FACT_KINDS] });
    for (const line of ['- "mandate" (any form): mandate_signature, mandate_scope, mandate_cap or mandate_expiry', '- "agent key / request / signature", "signed request", "shopping / software / AI agent": agent_signature, agent_key or agent_requests', '- "signature" (any form): also agent_signature or mandate_signature', 'the purchase was within the mandate', 'cited order_date or mandate_expiry fact', 'never that the account holder authorized'])
    { expect(p.system).toContain(line); expect(plain.system).not.toContain(line); }
    expect(plain.user).not.toMatch(/agent|mandate/);
  });
  it('another category gets the facts but no agent section', () => {
    const p = buildDraftPrompt({ category: 'not_received', facts: withAgent() });
    expect(p.user).not.toContain('Agent authorization');
    expect(manualPacket(withAgent(), 'not_received', { phrases })).toEqual(manualPacket(base, 'not_received', { phrases: EVIDENCE_PHRASES }));
  });
});
