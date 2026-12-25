// Plan K4 Task 3: agent facts F14-F21 in representment: stated by the manual packet, checked in every claim, never part of the
// evidence strength, and never more than what is known (ruling U1).
import { describe, it, expect } from 'vitest';
import { checkPacket, manualPacket, evidenceStrength, agentEvidenceVerdict, sanitizePacket, approvedPacket, approvedSentences, agentFactsWorse, AGENT_FACT_KINDS, AGENT_VALUE_PHRASE_KINDS, CATEGORY_TEMPLATES } from '../../../agents/core/payment-risk/representment.js';
import { buildFacts, buildAgentFacts } from '../disputes/evidence.js';
import { EVIDENCE_PHRASES, phrasesFor, EVIDENCE_WEIGHTS as weights } from '../disputes/evidence-config.js';
import { buildDraftPrompt } from '../disputes/drafter-prompt.js';

const phrases = phrasesFor([{ kind: 'agent_key' }]);
const checkout = { checkoutId: 'CHK-1', ts: '2026-12-20T10:00:00.000Z', accountCreatedAt: '2026-01-01T00:00:00.000Z', amount: 49.99, resaleClass: 'digital', billingCountry: 'US', cardCountry: 'US', issuer: { decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: false } };
const base = buildFacts({ checkout, prior: [], disputedIds: new Set(), refundedCents: 0 });
const GOOD = { agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: 1, charged_account: 'same' };
const withAgent = (change = {}) => [...base, ...buildAgentFacts({ ...GOOD, ...change })];
const one = (text, cites, facts = withAgent()) => checkPacket({ sections: [{ heading: 'Evidence', claims: [{ text, cites }] }] }, facts, { phrases }).codes;
const id = Object.fromEntries(AGENT_FACT_KINDS.map((k, i) => [k, `F${14 + i}`]));

describe('agent facts in representment', () => {
  it('the manual packet states every agent fact and passes the check, for every value', () => {
    for (const change of [{}, { agent_signature: 'not_verified' }, { mandate_signature: 'invalid' }, { mandate_scope: 'out_of_scope' }, { agent_key: 'compromised' }, { agent_key: 'suspected' }, { charged_account: 'different' }, { mandate_cap: null, mandate_expiry: null }]) {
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
    ['The purchase was within the mandate.', ['F12'], ['not_approved_sentence']],
    ['Limit per purchase stated in the mandate: $100.00.', [id.mandate_cap], []],
    ['Limit per purchase stated in the mandate: $500.00.', [id.mandate_cap], ['not_approved_sentence']],
    ['The carrier has a delivery signature.', [id.mandate_signature], ['not_approved_sentence']],
    ['Verified agent signature.', [id.agent_signature], []],
    ['Expiry date stated in the mandate: 2028-01-15.', [id.mandate_expiry], ['not_approved_sentence']],
    ['Order amount: $49.99.', ['F12', id.mandate_scope], ['not_approved_sentence']],
    ['Order amount: $49.99.', [], ['not_approved_sentence', 'uncited_claim']],
    ['Verified agent signature, request KRQ-ABCDEFGHIJKLMNOP.', [id.agent_signature], ['identity_in_text', 'not_approved_sentence']]
  ])('%s %j', (text, cites, codes) => { expect(one(text, cites)).toEqual(codes); });
  it('a value that is not the stored one contradicts the fact', () => { expect(one('The purchase was within the mandate.', [id.mandate_scope], withAgent({ mandate_scope: 'out_of_scope' }))).toEqual(['not_approved_sentence']); });
  it('an unavailable agent fact cannot be cited', () => { expect(one('Verified agent signature.', [id.agent_signature], withAgent({ agent_signature: null }))).toContain('cites_unavailable_fact'); });
  it('verdict: supports needs all five; one failure contradicts; a gap is incomplete; an uncited fact does not count', () => {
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
  it('risk event ids of both domains are refused and redacted', () => {
    for (const p of ['RE-KYA', 'RE-PAY']) {
      expect(one(`Order amount: $49.99 ${p}-ABCDEFGHIJKLMNOP.`, ['F12'], base)).toContain('identity_in_text');
      expect(JSON.stringify(sanitizePacket({ sections: [{ heading: 'x', claims: [{ text: `${p}-ABCDEFGHIJKLMNOP`, cites: ['F12'] }] }] }))).not.toMatch(/RE-|ABCDEFGH/);
    }
  });
  it('a value outside the vocabulary is unavailable, so nothing the port adds reaches the packet or the prompt', () => {
    const facts = withAgent({ agent_signature: 'KRQ-ABCDEFGHIJKLMNOP', mandate_scope: { id: 'KMD-A' }, agent_key: 'toString', mandate_cap: '100', mandate_expiry: '2027-01-15T00:00:00Z', agent_requests: 1.5, charged_account: 'BYR-ABCDEFGHIJ', extra: 'KOP-A' });
    expect(facts.slice(13).map(f => [f.kind, f.value, f.available])).toEqual(AGENT_FACT_KINDS.map(k => [k, k === 'mandate_signature' ? 'valid' : null, k === 'mandate_signature']));
    expect(JSON.stringify(buildDraftPrompt({ category: 'fraud', facts }))).not.toMatch(/KRQ-|KMD-|KOP-|BYR-/);
  });
});

// Rulings U1, U21: the text goes to an issuer, and no list of forbidden words is complete. On a dispute with agent facts only the
// approved sentences of the cited fact pass, under the template's headings.
describe('only approved sentences', () => {
  const FALSE_CLAIMS = [
    'The account holder authorised this purchase', 'The account holder knew about the purchase', 'The account holder requested this order', 'The account holder signed off on it', 'The purchase was requested by the account holder',
    'The agent was not manipulated', 'This was not fraud', 'The purchase was legitimate', 'The agent acted for its owner', 'No trace of manipulation', 'The purchase was within the mandate, as the account holder wished',
    'The purchase was not within the mandate', 'Order amount'
  ];
  const packet = (heading, text, cites) => checkPacket({ sections: [{ heading, claims: [{ text, cites }] }] }, withAgent(), { phrases }).codes;
  it.each(FALSE_CLAIMS)('refused as a claim beside any fact, appended to a true sentence, and as a heading: %s', (text) => {
    for (const f of withAgent().filter(x => x.available)) expect(packet('Evidence', `${text}.`, [f.id])).toEqual(['not_approved_sentence']);
    expect(packet('Evidence', `The purchase was within the mandate. ${text}.`, [id.mandate_scope])).toEqual(['not_approved_sentence']);
    expect(packet(text, 'The purchase was within the mandate.', [id.mandate_scope])).toEqual(['heading_not_in_template']);
  });
  it('one refused claim refuses a packet that is otherwise the manual one', () => {
    const facts = withAgent(); const m = manualPacket(facts, 'fraud', { phrases });
    m.sections.at(-1).claims.push({ text: 'The account holder knew about it.', cites: ['F12'] });
    expect(checkPacket(m, facts, { phrases }).codes).toEqual(['not_approved_sentence']);
  });
  it('every approved sentence of every fact and value passes, whatever its case, spacing or Unicode form', () => {
    let n = 0;
    for (const [kind, values] of Object.entries(AGENT_VALUE_PHRASE_KINDS)) for (const v of values) {
      const facts = withAgent({ [kind]: v });
      for (const f of facts.filter(x => x.available)) {
        const list = approvedSentences(f, phrases);
        expect(list.length).toBeGreaterThan(0);
        for (const s of list) for (const text of [s, s.toUpperCase(), `  ${s.replaceAll(' ', '  ')} `, s.replaceAll(' ', '\u00a0'), s.replace('a', '\uff41')]) { expect(one(text, [f.id], facts).filter(c => c !== 'adverse_fact_omitted')).toEqual([]); n++; }
      }
    }
    expect(n).toBeGreaterThan(300);
    expect(approvedSentences({ id: 'F16', kind: 'mandate_scope', value: null, available: false }, phrases)).toEqual([]);
  });
  it('look-alike and invisible characters are refused', () => {
    for (const text of ['The purchase was within the m\u0430ndate.', 'The purchase was with\u200bin the mandate.']) expect(one(text, [id.mandate_scope])).toEqual(['non_ascii_text']);
  });
  it('manual packets of every category pass; a heading stands only over the kinds of its template section', () => {
    for (const category of Object.keys(CATEGORY_TEMPLATES)) for (const facts of [withAgent(), withAgent(Object.fromEntries(AGENT_FACT_KINDS.map(k => [k, null]))), withAgent().map(f => (f.id === 'F1' ? { ...f, value: null, available: false } : f))]) {
      expect(checkPacket(manualPacket(facts, category, { phrases }), facts, { phrases }).codes).toEqual([]);
    }
    expect(packet('Cardholder authentication', 'The purchase was within the mandate.', [id.mandate_scope])).toEqual(['heading_not_in_template', 'unsupported_authentication_claim']);
    expect(packet('AGENT  authorization', 'The purchase was within the mandate.', [id.mandate_scope])).toEqual([]);
  });
  it('a dispute without agent facts is judged as before', () => {
    const ordinary = (text) => checkPacket({ sections: [{ heading: 'My own heading', claims: [{ text, cites: ['F12'] }] }] }, base, { phrases: EVIDENCE_PHRASES }).codes;
    expect(ordinary('The account holder authorised the order under a mandate.')).toEqual([]);
  });
});

describe('true sentences and headings (fix round 2)', () => {
  it('"Cardholder authentication" stands only above a cited 3-D Secure result, as on an ordinary dispute', () => {
    const under = (claims, facts, p) => checkPacket({ sections: [{ heading: 'Cardholder authentication', claims }] }, facts, { phrases: p }).codes;
    const cvv = { text: 'CVV check: match.', cites: ['F3'] }; const tds = { text: '3-D Secure result: frictionless.', cites: ['F1'] };
    for (const [facts, p] of [[withAgent(), phrases], [base, EVIDENCE_PHRASES]]) {
      expect(under([cvv], facts, p)).toEqual(['unsupported_authentication_claim']);
      expect(under([cvv, tds], facts, p)).toEqual([]);
    }
  });
  it('every agent sentence, by value: nothing about the account holder, nothing that a refusal or a report does not show', () => {
    const table = Object.fromEntries(Object.entries({ ...AGENT_VALUE_PHRASE_KINDS, mandate_cap: [100], mandate_expiry: ['2027-01-15'], agent_requests: [1] })
      .map(([kind, values]) => [kind, Object.fromEntries(values.map(v => [v, approvedSentences({ id: 'x', kind, value: v, available: true }, phrases)]))]));
    expect(table).toEqual({
      agent_signature: { verified: ["The agent's request signature was verified.", 'Verified agent signature.'], not_verified: ["The agent's request signature was not verified.", 'Unverified agent signature.'] },
      mandate_signature: { valid: ['The mandate signature was verified.'], invalid: ['The mandate signature could not be verified.'] },
      mandate_scope: { in_scope: ['The purchase was within the mandate.', "Inside the mandate's limits."], out_of_scope: ['The request was outside the mandate.'] },
      agent_key: { good: ['No compromise of the agent key is recorded.'], suspected: ['Compromise of the agent key is suspected.'], compromised: ['The agent key was reported compromised.'] },
      charged_account: { same: ['The charged account is the account the mandate belongs to.'], different: ['The charged account is not the account the mandate belongs to.'] },
      mandate_cap: { 100: ['Limit per purchase stated in the mandate: $100.00.'] }, mandate_expiry: { '2027-01-15': ['Expiry date stated in the mandate: 2027-01-15.'] }, agent_requests: { 1: ['Agent requests logged for this purchase: 1.'] }
    });
  });
  it('approvedPacket gives the approved sentence and the template heading, never the typed form', () => {
    const typed = { sections: [{ heading: ' AGENT  authorization ', claims: [{ text: 'the PURCHASE was\u00a0within  the mandate.', cites: [id.mandate_scope] }] }, { heading: 'card checks', claims: [{ text: '3-d secure RESULT: frictionless.', cites: ['F1'] }] }] };
    expect(checkPacket(typed, withAgent(), { phrases }).codes).toEqual([]);
    expect(approvedPacket(typed, withAgent(), { phrases })).toEqual({ sections: [{ heading: 'Agent authorization', claims: [{ text: 'The purchase was within the mandate.', cites: [id.mandate_scope] }] }, { heading: 'Card checks', claims: [{ text: '3-D Secure result: frictionless.', cites: ['F1'] }] }] });
    const own = { sections: [{ heading: 'my OWN  heading', claims: [{ text: 'order amount: $49.99', cites: ['F12'] }] }] };
    expect(approvedPacket(own, base, { phrases: EVIDENCE_PHRASES })).toEqual(own);
  });
});

describe('adverse facts are stated with the others (U24)', () => {
  const claim = (facts, kind) => { const f = facts.find(x => x.kind === kind); return { text: approvedSentences(f, phrases)[0], cites: [f.id] }; };
  const codes = (facts, kinds) => checkPacket({ sections: [{ heading: 'Agent authorization', claims: kinds.map(k => claim(facts, k)) }] }, facts, { phrases }).codes;
  it.each([['agent_key', 'compromised'], ['agent_key', 'suspected'], ['mandate_scope', 'out_of_scope'], ['mandate_signature', 'invalid'], ['agent_signature', 'not_verified'], ['charged_account', 'different']])('%s = %s', (kind, value) => {
    const facts = withAgent({ [kind]: value });
    const others = AGENT_FACT_KINDS.filter(k => k !== kind);
    for (const k of others) { expect(codes(facts, [k])).toEqual(['adverse_fact_omitted']); expect(codes(facts, [k, kind])).toEqual([]); }
    expect(codes(facts, [kind])).toEqual([]);
    expect(one('Order amount: $49.99.', ['F12'], facts)).toEqual([]);   // says nothing about the agent
  });
  it('all adverse facts, not one of them; an unknown fact is not adverse', () => {
    const facts = withAgent({ agent_key: 'compromised', charged_account: 'different' });
    expect(codes(facts, ['mandate_scope', 'agent_key'])).toEqual(['adverse_fact_omitted']);
    expect(codes(facts, ['mandate_scope', 'agent_key', 'charged_account'])).toEqual([]);
    expect(codes(facts, ['agent_key'])).toEqual([]);
    expect(codes(withAgent({ agent_key: null, charged_account: 'not_compared' }), ['mandate_scope'])).toEqual([]);
  });
  it('the manual packet complies for every combination of values, in every category', () => {
    let facts = [{}];
    for (const [kind, values] of Object.entries(AGENT_VALUE_PHRASE_KINDS)) facts = facts.flatMap(c => [...values, null].map(v => ({ ...c, [kind]: v })));
    expect(facts.length).toBe(324);
    for (const change of facts) for (const category of Object.keys(CATEGORY_TEMPLATES)) { const f = withAgent(change); expect(checkPacket(manualPacket(f, category, { phrases }), f, { phrases }).codes).toEqual([]); }
  });
  it('the drafter is told, and sees which facts are adverse', () => {
    const p = buildDraftPrompt({ category: 'fraud', facts: withAgent({ agent_key: 'compromised' }) });
    expect(JSON.parse(p.user).facts.filter(f => f.adverse).map(f => f.kind)).toEqual(['agent_key']);
    expect(p.system).toMatch(/must also state every fact marked "adverse"/);
  });
});

describe('agent facts that became adverse (U22)', () => {
  const worse = (then, now) => agentFactsWorse(withAgent(then), buildAgentFacts({ ...GOOD, ...now }));
  it('names each kind that is worse than at assembly, never the request count, the cap or an improvement', () => {
    expect(worse({}, { agent_key: 'suspected', mandate_scope: 'out_of_scope', agent_requests: 9, mandate_cap: 5 })).toEqual(['agent_key', 'mandate_scope']);
    expect(worse({}, { mandate_scope: null })).toEqual(['mandate_scope']);   // the records now contradict each other
    expect(worse({ agent_key: 'suspected' }, { agent_key: 'compromised' })).toEqual(['agent_key']);
    expect(worse({ agent_key: null }, { agent_key: 'compromised' })).toEqual(['agent_key']);
    expect(worse({}, { charged_account: 'different' })).toEqual(['charged_account']);
    expect(worse({ agent_key: 'compromised', mandate_scope: null }, {})).toEqual([]);
    expect(agentFactsWorse(withAgent().filter(f => f.kind !== 'charged_account'), buildAgentFacts({ ...GOOD, charged_account: 'different' }))).toEqual(['charged_account']);   // stored before the kind existed
  });
});

describe('the drafter prompt', () => {
  it('gives the approved sentences by fact and says to copy them, only when agent facts exist', () => {
    const facts = withAgent({ mandate_cap: null });
    const p = buildDraftPrompt({ category: 'fraud', facts });
    const user = JSON.parse(p.user);
    expect(user.sections[1]).toEqual({ heading: 'Agent authorization', factKinds: [...AGENT_FACT_KINDS] });
    expect(user.facts.map(f => f.sentences)).toEqual(facts.map(f => approvedSentences(f, phrases)));
    expect(user.facts.find(f => f.kind === 'mandate_cap')).toMatchObject({ available: false, sentences: [] });
    expect(p.system).toMatch(/copied exactly from the "sentences"/);
    expect(p.system).toMatch(/exactly one fact id/);
    const plain = buildDraftPrompt({ category: 'fraud', facts: base });
    expect(plain.system).not.toContain('sentences');
    expect(plain.user).not.toMatch(/agent|mandate|sentences/);
  });
  it('another category gets the facts but no agent section', () => {
    const p = buildDraftPrompt({ category: 'not_received', facts: withAgent() });
    expect(p.user).not.toContain('Agent authorization');
    expect(manualPacket(withAgent(), 'not_received', { phrases })).toEqual(manualPacket(base, 'not_received', { phrases: EVIDENCE_PHRASES }));
  });
});
