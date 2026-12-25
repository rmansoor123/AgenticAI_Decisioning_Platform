// plan K3 Task 8a: the Agent Farms and KYA Benchmark pages and the reputation card. Same method as ui-kya-views.test.js (no
// DOM: markup through react-dom/server). What a reader must get: the reason beside every number, "nothing was blocked",
// Unrated as its own state, misses shown as misses, and strings as text.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { benchmarkReports } from '../benchmark-reports.js';

globalThis.React = React;
const { farmReason, errorText, FARM_SHADOW } = await import('../../../../src/components/kya/kyaFormat.js');
const { default: AgentFarms } = await import('../../../../src/pages/kya/AgentFarms.jsx');
const { default: KyaLoadError } = await import('../../../../src/components/kya/KyaLoadError.jsx');
const { default: FarmTable } = await import('../../../../src/components/kya/farms/FarmTable.jsx');
const { FarmFacts } = await import('../../../../src/components/kya/farms/FarmDetail.jsx');
const { default: FarmGraph } = await import('../../../../src/components/kya/farms/FarmGraph.jsx');
const { ReputationFacts } = await import('../../../../src/components/kya/ReputationCard.jsx');
const { default: KyaBenchmark, BenchmarkBody } = await import('../../../../src/pages/kya/KyaBenchmark.jsx');

const html = (component, props) => renderToStaticMarkup(React.createElement(component, props));
const text = (component, props) => html(component, props).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"');
afterEach(() => vi.unstubAllGlobals());

const FARM = Object.freeze({
  campaignId: `KFM-${'A'.repeat(16)}`, status: 'ACTIVE', operatorId: `KOP-${'A'.repeat(16)}`, families: ['scalping'], memberCount: 8, checkoutCount: 30,
  firstSeenAt: '2026-12-21T10:00:00.000Z', lastSeenAt: '2026-12-21T11:00:00.000Z', closedReason: null, originId: null, foundLate: false, shared: { instrument: 2, device: 1, destination: 0 },
  evidence: { scalping: { resale_share: 0.8, counterparty_focus: 0.92, principals_per_instrument: 4, operator_principals: 8 } }, simulated: true
});
const DETAIL = Object.freeze({
  ...FARM, conditions: [{ family: 'scalping', known: true, conditions: [{ id: 'counterparty_focus', value: 0.92, threshold: 0.5 }, { id: 'principals_per_instrument', value: 4, threshold: 3 }] }],
  rule: { version: 'v', comparable: true, minPrincipals: 3 }, highest: { counterparty_focus: 0.95 }, members: ['…abcd', '…efgh'], agentIds: ['KAG-AAAAAAAAAAAAAAAA'],
  nodes: { operator: 1, agents: 1, principals: 8, instrument: 2, device: 1, destination: 0 }, crossOperatorLinks: 1
});

describe('farm reasons in words', () => {
  it('who shares what, and what each family saw, as shares of the linked group', () => {
    expect(farmReason(FARM)).toBe('8 principals share 2 cards and 1 device. Scalping: 80 % of the linked group\'s purchases are easy to resell; 92 % of its purchases at one counterparty; 4 principals on one card; 8 principals in the group.');
    expect(farmReason({ ...FARM, shared: {}, families: [], evidence: {} })).toBe('8 principals are linked to each other.');
  });
});

describe('Agent Farms', () => {
  it('without the admin token it asks for it and reads nothing', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    expect(text(AgentFarms, {})).toMatch(/admin token/);
    expect(text(AgentFarms, {})).toContain(FARM_SHADOW);
  });
  it('the table: reason beside the counts, origin and found late in words, an empty state', () => {
    const t = text(FarmTable, { farms: [{ ...FARM, originId: `KFM-${'B'.repeat(16)}` }, { ...FARM, campaignId: `KFM-${'C'.repeat(16)}`, status: 'CLOSED', closedReason: 'stale', foundLate: true }], onSelect: () => {} });
    expect(t).toContain('8 principals share 2 cards and 1 device');
    expect(t).toContain(`continues an earlier group (KFM-${'B'.repeat(16)})`);
    expect(t).not.toContain('penalised');
    expect(t).toMatch(/found late/);
    expect(t).toContain('no new evidence for 24 h');
    expect(text(FarmTable, { farms: [], onSelect: () => {} })).toContain('No agent farms');
  });
  it('a farm that was merged says into which one', () => {
    const t = text(FarmTable, { farms: [{ ...FARM, status: 'CLOSED', closedReason: 'superseded', supersededBy: `KFM-${'D'.repeat(16)}` }], onSelect: () => {} });
    expect(t).toContain(`closed: merged into another farm (KFM-${'D'.repeat(16)})`);
  });
  it('the detail: each condition beside its threshold, honest businesses named, nothing blocked', () => {
    const t = text(FarmFacts, { f: DETAIL });
    expect(t).toContain(FARM_SHADOW);
    expect(t).toMatch(/92 % at least 50 %/);
    expect(t).toMatch(/4 at least 3/);
    expect(t).toMatch(/charities/);
    expect(t).toMatch(/schools/);
    expect(t).toMatch(/shared cloud browser|share one cloud browser/);
    expect(t).toMatch(/highest value of each measure at the checkouts that met a condition set/i);
    expect(t).toContain('…abcd');
    expect(t).toContain('6 more not shown');
  });
  it('an unknown group is "not known live", never met or not met; thresholds of another rule are not shown', () => {
    const unknown = text(FarmFacts, { f: { ...DETAIL, conditions: [{ family: 'testing', known: false, conditions: [{ id: 'declined_share', value: 0.5, threshold: 0.3 }] }] } });
    expect(unknown).toContain('not known live');
    expect(unknown).not.toMatch(/at least 30 %|50 %|Threshold/);
    const old = text(FarmFacts, { f: { ...DETAIL, rule: { version: 'old', comparable: false, minPrincipals: null }, conditions: [{ family: 'testing', known: true, conditions: [{ id: 'declined_share', value: 0.5, threshold: null }] }] } });
    expect(old).toContain('another version of the rule');
  });
  it('the drawing says its counts in words', () => {
    expect(html(FarmGraph, { nodes: DETAIL.nodes })).toContain('aria-label="1 operator, 1 agent, 8 principals, 2 cards, 1 device, 0 delivery addresses"');
  });
  it('strings render as text', () => {
    const evil = '<img src=x onerror=alert(1)>';
    for (const out of [html(FarmTable, { farms: [{ ...FARM, operatorId: evil, closedReason: evil }], onSelect: () => {} }), html(FarmFacts, { f: { ...DETAIL, members: [evil], agentIds: [evil] } })]) expect(out).not.toContain('<img');
  });
  it('K3 off (503) and a wrong token are said in words, with a way to try again', () => {
    const shown = (error) => text(KyaLoadError, { error: errorText(error), stale: false, busy: false, onRetry: () => {} });
    expect(shown(Object.assign(new Error('migration_032_missing'), { status: 503, migrationRequired: true }))).toContain('apply migration 032');
    expect(shown(Object.assign(new Error('intelligence_off:disabled_by_env'), { status: 503 }))).toContain('Behaviour, farms and reputation are off');
    expect(shown(Object.assign(new Error('x'), { status: 401, adminRequired: true }))).toContain('admin token is missing or was rejected');
  });
  it('API refusals become sentences', () => {
    const e = (message, migrationRequired) => Object.assign(new Error(message), { status: 503, migrationRequired });
    expect(errorText(e('migration_032_missing', true))).toMatch(/032/);
    expect(errorText(e('intelligence_off:disabled_by_env'))).toMatch(/^Behaviour, farms and reputation are off/);
  });
});

const REP = Object.freeze({
  operatorId: 'KOP-AAAAAAAAAAAAAAAA', status: 'active', computed: true, state: 'rated', score: 20.5, computedAt: '2026-12-21T11:00:00.000Z', reasons: [{ code: 'rep_farm_active', points: 40, count: 1 }],
  recommendBelow: 40, minAttributable: 20, windowDays: 90, events: [{ code: 'rep_farm_active', points: 39.5, ts: '2026-12-21T10:00:00.000Z' }], truncated: false,
  recommendation: { below: true, heldBack: false, latest: { ts: '2026-12-21T11:00:00.000Z', mode: 'shadow', outcome: 'would_have', reasonCodes: ['rep_farm_active'], from: 'reputation' } }
});
describe('operator reputation', () => {
  it('reasons beside the recommendation; recommendation only', () => {
    const t = text(ReputationFacts, { r: REP });
    expect(t).toContain('Recommendation only');
    expect(t).toContain('20.5');
    expect(t).toMatch(/agent farm.*40/i);
    expect(t).toMatch(/would have/i);
    expect(t).toContain('39.5');
  });
  it('a recommendation held back is said with its reasons', () => {
    const t = text(ReputationFacts, { r: { ...REP, recommendation: { below: true, heldBack: true, latest: { ...REP.recommendation.latest, from: 'failed_checks', reasonCodes: ['operator_failures'] } } } });
    expect(t).toMatch(/held back/i);
    expect(t).toContain('operator failures');
    expect(t).toMatch(/agent farm/i);
  });
  it('Unrated is its own state, not a score of zero', () => {
    const t = text(ReputationFacts, { r: { ...REP, computed: false, state: 'unrated', score: null, reasons: [], events: [], recommendation: { below: false, heldBack: false, latest: null } } });
    expect(t).toContain('Unrated');
    expect(t).toContain('fewer than 20');
    expect(t).not.toMatch(/\b0 of 100|score 0\b/i);
    expect(t).toContain('No events');
  });
});

describe('KYA Benchmark', () => {
  const data = { reports: benchmarkReports(), model: { cards: [], unavailable: [{ kind: 'kya_model', reason: 'model card unavailable (model not placed)' }] } };
  const held = data.reports[0].report;
  const t = text(BenchmarkBody, { data });
  it('calls them simulator results and shows every limit in full, above the numbers', () => {
    expect(t).toMatch(/simulator results/i);
    for (const limit of held.limits) expect(t, limit.slice(0, 40)).toContain(limit);
    expect(t.indexOf(held.limits.at(-1))).toBeLessThan(t.indexOf('84.8 %'));
  });
  it('leads with the held-out run: misses as misses, precision and lookalikes first, then money, then the model', () => {
    expect(t).toMatch(/Missed/);
    expect(t).toContain('84.8 %');
    expect(t).toContain('39 of 46');
    expect(t).toContain('0.58 %');
    const below = t.slice(t.indexOf(held.limits.at(-1)) + held.limits.at(-1).length);   // the limits mention money and seeds too
    const order = ['Held-out run', 'Farm precision', 'Honest lookalike checkouts raised', 'Farm recall', 'Money, in both estimates', 'The model', 'Four configurations'].map(s => below.indexOf(s));
    expect(order.every((at, i) => at > (order[i - 1] ?? -1))).toBe(true);
    expect(t).not.toContain('all_judge');
  });
  it('both money estimates with intervals, the run without the disclosed seed with its disclosure, offices in the lookalike table', () => {
    expect(t).toContain('40.6 %');
    expect(t).toContain('4.8 %');
    expect(t).toContain('34.1 %');
    expect(t).toMatch(/Without seed 3301/);
    expect(t).toContain('87.5 %');
    expect(t.split(held.limits.find(l => l.startsWith('Seed 3301'))).length).toBeGreaterThan(2);
    expect(t).toMatch(/office/);
    expect(t).toMatch(/proves nothing/);
    expect(t).toMatch(/adds no enforcement/);
    expect(t).toContain('model not placed');
  });
  it('kinds left out of training: the trainer\'s test split, named, under a heading of its own and not as held-out', () => {
    const headings = [...html(BenchmarkBody, { data }).matchAll(/<section.*?<h2[^>]*>(.*?)<\/h2>(.*?)<\/section>/gs)];
    const [own, ...more] = headings.filter(([, , body]) => body.includes('Recall when left out of training'));
    expect(more).toEqual([]);
    expect(own[1]).not.toMatch(/held-out/i);
    expect(text(BenchmarkBody, { data })).toContain(held.leaveOneFarmKindOut.source.replace(/&/g, '&amp;'));
  });
  it('the money goal says "at least", as it was judged', () => {
    expect(t).toContain('at least USD 0.00 (what the K2 rules stop)');
  });
  it('a report that is missing, and no admin token', () => {
    expect(text(BenchmarkBody, { data: { reports: [{ id: 'held_out', available: false }], model: data.model } })).toContain('not available');
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    expect(text(KyaBenchmark, {})).toMatch(/admin token/);
  });
});
