// backend/services/kya/__tests__/later-evidence.test.js — plan K5 Task 9: a dispute reads the later page check too. Every combination of
// a first and a later assessment, what the person reads, and that no party depends on it.
import { describe, it, expect } from 'vitest';
import { proposeLiability } from '../../../agents/core/agent-identity/liability.js';
import { AgentEvidence, manipulationOf } from '../liability/agent-evidence.js';

const AT = '2026-12-25T22:10:05.000Z';
const V3 = 'kya-hijack-v3';
const look = (o = {}) => ({ version: V3, level: 0, signals: [], pagesRead: 3, degraded: false, pagesPending: 0, pagesUnscored: 0, steerFlagged: 0, ...o });
const older = (o = {}) => ({ version: V3, level: 0, signals: [], pagesRead: 3, degraded: false, ...o });   // without the classifier's fields
const FIRST = {
  missing: undefined, 'v2 clean': older({ version: 'kya-hijack-v2' }), 'classifier off, clean': older(), clean: look(), unscored: look({ pagesUnscored: 1 }), degraded: look({ degraded: true, pagesUnscored: 2 }),
  'page limit': look({ degraded: true, pagesRead: 50 }), trace: look({ level: 2 }), 'trace, degraded': look({ level: 3, degraded: true, pagesUnscored: 1 }), 'unknown version': look({ version: 'kya-hijack-v0', level: 3 }), malformed: look({ level: '3' })
};
const later = (o) => ({ ...look(o), at: AT, reason: 'scored' });
const LATER = {
  none: undefined, clean: later(), trace: later({ level: 2 }), 'trace, degraded': later({ level: 3, degraded: true, pagesUnscored: 1 }), degraded: later({ degraded: true }), 'page limit': later({ degraded: true, pagesRead: 50 }),
  unscored: later({ pagesUnscored: 1 }), 'unknown version': later({ version: 'kya-hijack-v9', level: 3 }), malformed: later({ level: '3' })
};
// T: trace, at the purchase; L: trace, only in the later check; n: no trace, first check; N: no trace, later check; ?: not checked; l: page limit; i: incomplete
const EXPECTED = {
  //                        none clean trace trace,degr. degraded limit unscored unknown malformed
  missing: '?NLLiliii', 'v2 clean': 'nNLLiliii', 'classifier off, clean': 'nNLLiliii', clean: 'nNLLiliii', unscored: 'iNLLiliii', degraded: 'iNLLiliii',
  'page limit': 'lNLLiliii', trace: 'TTTTTTTTT', 'trace, degraded': 'TTTTTTTTT', 'unknown version': 'iNLLiliii', malformed: 'iNLLiliii'
};
const MEANS = {
  T: { hijackSignal: true, hijackGap: null }, L: { hijackSignal: true, hijackGap: null, laterCheckAt: AT }, n: { hijackSignal: false, hijackGap: null }, N: { hijackSignal: false, hijackGap: null, laterCheckAt: AT },
  '?': { hijackSignal: null, hijackGap: 'not_checked' }, l: { hijackSignal: null, hijackGap: 'page_limit' }, i: { hijackSignal: null, hijackGap: 'incomplete' }
};
const combinations = Object.keys(FIRST).flatMap(f => Object.keys(LATER).map((l, i) => [f, l, EXPECTED[f][i]]));
const row = (hijack, hijackLater, result = 'verified') => ({ result, ...(hijack ? { hijack } : {}), ...(hijackLater === undefined ? {} : { hijackLater }) });
const ok = { found: true, codes: [], signatureVerified: true, mandateSignature: 'valid', scope: 'in_scope', keyCompromise: 'none', reservation: 'settled', compared: { amount: 'same', currency: 'same', counterparty: 'same', account: 'same' } };
const findingOf = (v, more = {}) => proposeLiability({ ...ok, ...more, ...manipulationOf(v) });

describe('the first and the later page check together', () => {
  it.each(combinations)('first %s, later %s: %s', (f, l, means) => {
    // the detector is named by the row the answer rests on; v2 is the quoted one, and an unknown version is never named
    const restsOnFirst = means === 'T' || ['none', 'unknown version', 'malformed'].includes(l);
    const detector = restsOnFirst && ['missing', 'v2 clean', 'unknown version'].includes(f) ? {} : { detector: V3 };
    expect(manipulationOf(row(FIRST[f], LATER[l]))).toEqual({ ...MEANS[means], ...detector, unusualIntent: false });
  });
  it.each(combinations)('first %s, later %s: an unusual intent is that of the check at the purchase', (f, l) => {
    const unusual = (h) => h && { ...h, signals: ['category_outside_agent'] };
    expect(manipulationOf(row(unusual(FIRST[f]), LATER[l])).unusualIntent).toBe(f !== 'missing');
    expect(manipulationOf(row(FIRST[f], unusual(LATER[l]))).unusualIntent).toBe(false);
  });
  it.each([
    ['no time', { at: undefined }], ['a time that is none', { at: 'SLR-A1' }], ['a time in other words', { at: '25 Dec 2026' }], ['a level there is not', { level: 4 }], ['no level', { level: undefined }], ['half a level', { level: 2.5 }],
    ['degraded not said', { degraded: undefined }], ['unscored pages not said', { pagesUnscored: undefined }], ['unscored pages no count', { pagesUnscored: -1 }], ['no version', { version: undefined }]
  ])('a later row with %s finds nothing and rules nothing out', (_n, wrong) => {
    for (const level of [0, 3]) expect(manipulationOf(row(FIRST.clean, { ...later({ level }), ...wrong }))).toMatchObject({ hijackSignal: null, hijackGap: 'incomplete' });
    expect(manipulationOf(row(FIRST.trace, { ...later(), ...wrong }))).toMatchObject({ hijackSignal: true });   // what the first one found stays
  });
  it('a later row that is no object prevents "none found"; null is no row', () => {
    for (const wrong of ['x', 3, [], {}]) expect(manipulationOf(row(FIRST.clean, wrong)).hijackSignal).toBeNull();
    expect(manipulationOf(row(FIRST.clean, null)).hijackSignal).toBe(false);
  });
  it('a first check whose unscored pages are no count does not say "none found"', () => { for (const wrong of ['0', -1, NaN]) expect(manipulationOf(row(look({ pagesUnscored: wrong })))).toMatchObject({ hijackSignal: null, hijackGap: 'incomplete' }); });
  it('a refused request was never assessed, whatever its row holds', () => { expect(manipulationOf(row(FIRST.clean, LATER.trace, 'invalid'))).toMatchObject({ hijackSignal: null, hijackGap: 'not_checked' }); });
  it('the input is as before where the later check adds nothing: the digest of such a case stays', () => {
    const before = manipulationOf(row(FIRST.degraded));
    expect(manipulationOf(row(FIRST.degraded, LATER.degraded))).toEqual(before);
    expect(manipulationOf(row(FIRST.trace, LATER.trace))).toEqual(manipulationOf(row(FIRST.trace)));
    expect(manipulationOf(row(FIRST['v2 clean']))).toEqual({ hijackSignal: false, hijackGap: null, unusualIntent: false });
  });
});

describe('what the person reads', () => {
  const limit = (f, code) => f.limits.find(l => l.code === code).text;
  it('a trace: found at the purchase, or only later, with the time and that there was no such warning before', () => {
    const early = findingOf(row(FIRST.trace, LATER.trace)); const late = findingOf(row(FIRST.degraded, LATER.trace));
    expect([early.rule, late.rule]).toEqual(['hijack_suspected', 'hijack_suspected']);
    expect(early.text).toMatch(/The check made at the purchase found them\.$/);
    expect(late.text).toMatch(/Only the later check found them, on 2026-12-25 at 22:10 UTC: this warning did not exist when the agent bought\. In its held-out test this check flagged 19 of 24 manipulated purchases and 18 of 1,811 others, all after reading an attack page\.$/);
    expect(early.text).not.toMatch(/1,811/); expect(findingOf(row(FIRST.clean, later({ level: 2, version: 'kya-hijack-v2' }))).text).toMatch(/when the agent bought\.$/);   // no figures of that kind
    const beside = (v) => limit(findingOf(v, { keyCompromise: 'confirmed' }), 'manipulation_trace_found');
    expect(beside(row(FIRST.trace))).toMatch(/The check made at the purchase/); expect(beside(row(FIRST.clean, LATER.trace))).toMatch(/did not exist when the agent bought\. .* 18 of 1,811 others/);
  });
  it('no trace: the figures are those of the check that was made', () => {
    const first = findingOf(row(FIRST.clean)); const second = findingOf(row(FIRST.degraded, LATER.clean));
    for (const t of [first.text, limit(first, 'no_manipulation_trace_found')]) { expect(t).toContain('but 0 of 24 manipulated purchases in the check at the purchase, the only one made here'); expect(t).not.toMatch(/19 of 24/); }
    for (const t of [second.text, limit(second, 'no_manipulation_trace_found')]) { expect(t).toContain('19 of 24 manipulated purchases in the later check, which was made here on 2026-12-25 at 22:10 UTC (few cases: 95 % interval 60 to 91 %)'); expect(t).not.toMatch(/ 0 of 24|not read here/); }
  });
  it('no text holds anything of the row but the time', () => { expect(JSON.stringify(findingOf(row(FIRST.degraded, { ...LATER.trace, signals: ['SECRET'], layers: ['SECRET'], pageId: 'KPG-SECRET' })))).not.toMatch(/SECRET/); });
});

it('a later check is open while pages wait and the purchase is younger than a day', async () => {
  const HOUR = 3600e3; const waiting = { result: 'verified', ts: AT, hijack: look({ degraded: true, pagesPending: 1, pagesUnscored: 1 }) };
  const open = (v, age = HOUR) => new AgentEvidence({ stores: {}, verificationOf: async () => v }).laterCheckOpen({ checkoutId: 'CHK-1' }, Date.parse(AT) + age);
  expect([await open(waiting), await open(waiting, 24 * HOUR - 1), await open(waiting, 24 * HOUR)]).toEqual([true, true, false]);
  expect(await open({ ...waiting, hijack: { ...waiting.hijack, level: 1 } })).toBe(true);   // no trace yet
  for (const v of [null, { ...waiting, hijackLater: LATER.clean }, { ...waiting, hijackLater: {} }, { ...waiting, result: 'invalid' }, { ...waiting, ts: undefined }, { ...waiting, hijack: { ...waiting.hijack, level: 2 } }, { ...waiting, hijack: { ...waiting.hijack, level: 3 } }, { ...waiting, hijack: FIRST.unscored }, { ...waiting, hijack: FIRST['v2 clean'] }]) expect(await open(v)).toBe(false);
});

it('no page check changes the party that is proposed', () => {
  const others = [{}, { keyCompromise: 'confirmed' }, { keyCompromise: 'suspected' }, { codes: ['signature_invalid'], signatureVerified: false }, { codes: ['mandate_expired'], scope: 'out_of_scope', reservation: 'none', compared: { ...ok.compared, counterparty: 'not_compared' } },
    { codes: ['mandate_agent_mismatch'], reservation: 'none' }, { mandateSignature: 'invalid' }, { scope: 'inconsistent' }, { reservation: 'released' }];
  const parties = others.map(o => new Set(combinations.map(([f, l]) => findingOf(row(FIRST[f], LATER[l]), o).party)));
  expect(parties.map(p => p.size)).toEqual(others.map(() => 1));
  expect(parties.map(p => [...p][0])).toEqual([null, 'operator', null, 'platform', 'operator', 'platform', null, null, null]);
});
