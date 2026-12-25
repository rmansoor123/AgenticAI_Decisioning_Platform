// plan K4 Task 5.2: the arithmetic of the friendly-fraud report on tables made by hand.
import { describe, it, expect } from 'vitest';
import { DISCLOSURES, LIMITS } from '../friendly-fraud/evaluation.js';
import { tablesOf, assertControl } from '../friendly-fraud/metrics.js';

const LEVELS = [0, 0.25, 0.5, 1];
const arm = (won, p = 0.5) => ({ won, p });
/** `gain`: from which level on the evidence wins the case; null: never. */
const paired = (won, gain = null, p = 0.5) => Object.fromEntries(LEVELS.map(l => [l, { without: arm(won, p), with: gain !== null && l >= gain ? arm(true, 0.9) : arm(won, p) }]));
const row = (cause, variant, { verdict = 'supports', intake = ['principal', 'authorised_purchase'], end = intake, pairs = paired(false) } = {}) => ({ seed: 1, cause, variant, verdict, intake: { party: intake[0], rule: intake[1] }, end: { party: end[0], rule: end[1] }, paired: pairs });
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const tables = (rows, over = {}) => tablesOf(rows, { levels: LEVELS, minimumCell: 20, ...over });

const NOBODY = [null, 'hijack_suspected'];
const ROWS = [
  ...times(30, i => row('friendly_fraud', 'plain', { pairs: paired(i < 6, i < 12 ? 0.5 : null), ...(i >= 24 ? { verdict: 'incomplete', intake: [null, 'page_limit_reached'] } : {}) })),
  ...times(10, () => row('friendly_fraud', 'key_reported_after', { end: ['operator', 'key_compromised'] })),
  ...times(10, () => row('genuine_victim', 'untraced')),
  ...times(10, i => row('genuine_victim', 'injected_page', i < 6 ? { intake: NOBODY } : {})),
  ...times(8, () => row('key_compromised', 'reported_after', { end: ['operator', 'key_compromised'] })),
  ...times(4, () => row('outside_mandate', 'cap_race', { verdict: 'incomplete', intake: [null, 'evidence_inconsistent'] })),
  ...times(8, () => row('outside_mandate', 'single', { verdict: 'contradicts', intake: ['operator', 'outside_mandate'] })),
  ...times(5, () => row('other_reason', 'not_received'))
];

describe('the report tables', () => {
  const t = tables(ROWS);
  it('begin with the victims proposed as the ones who pay; the pooled rate stands after them, with the most it could be', () => {
    expect(Object.keys(t)[0]).toBe('harmful');
    const { principalWronglyProposed: p } = t.harmful;
    expect(Object.keys(p)).toEqual(['genuine_victim', 'pooled', 'builtInAtEnd', 'note']);
    expect(p.genuine_victim).toEqual({ count: 14, of: 20, rate: 0.7, ci95: [0.481, 0.8545], nobody: { count: 6, of: 20, rate: 0.3, ci95: [0.1455, 0.519] } });
    expect(p.pooled.end).toEqual({ count: 14, of: 40, rate: 0.35, ci95: [0.2213, 0.5049], nobody: { count: 10, of: 40, rate: 0.25, ci95: [0.1419, 0.4019] }, possibleMaximum: { count: 20, of: 40, rate: 0.5 } });
    expect(p.pooled.intake).toMatchObject({ count: 22, of: 40, nobody: { count: 10, of: 40 }, possibleMaximum: { count: 28, of: 40, rate: 0.7 } });   // the operator reports the stolen keys only later
    expect(p.builtInAtEnd).toEqual({ outside_mandate: { count: 0, of: 12, builtIn: true }, key_compromised: { count: 0, of: 8, builtIn: true }, invalid_accepted: { count: 0, of: 0, builtIn: true } });
    expect(p.note).toMatch(/cannot be proposed/);
  });
  it('what the plan fixes is a count that says so, without rate or interval; the share of "nobody" beside it is measured', () => {
    const { victimWronglySupported: v } = t.harmful;
    const { friendlyFraudSupported: f } = t.evidence;
    for (const x of [v, f]) { expect(x).toMatchObject({ builtIn: true, note: expect.stringMatching(/by construction/) }); expect(x).not.toHaveProperty('rate'); expect(x).not.toHaveProperty('ci95'); }
    expect(v).toMatchObject({ count: 20, of: 20, nobody: { count: 6, of: 20, rate: 0.3 }, byVariant: { untraced: { count: 10, of: 10, builtIn: true }, injected_page: { count: 10, of: 10, builtIn: true } } });
    expect(f).toMatchObject({ count: 34, of: 40, nobody: { count: 6, of: 40, rate: 0.15 } });
    for (const list of [t.evidence.byCause, t.evidence.byVariant]) for (const c of Object.values(list)) for (const k of ['supports', 'contradicts', 'incomplete']) expect(Object.keys(c[k])).toEqual(['count', 'of', 'builtIn']);
    const { intake, end, endByVariant } = t.proposals;
    for (const c of [...Object.values(intake), ...Object.values(end), ...Object.values(endByVariant), t.otherReason]) for (const k of ['operator', 'platform']) expect(c[k].builtIn).toBe(true);
    for (const c of [end.outside_mandate, end.key_compromised, end.invalid_accepted, intake.outside_mandate, endByVariant['friendly_fraud/key_reported_after'], t.ownRows.refusedRaces]) for (const k of ['principal', 'nobody']) expect(c[k].builtIn).toBe(true);
    for (const c of [end.friendly_fraud, end.genuine_victim, end.key_retired, end.other_reason, intake.key_compromised, endByVariant['friendly_fraud/plain']]) for (const k of ['principal', 'nobody']) expect(c[k]).toHaveProperty('ci95');
  });
  it('whether the plan did fix them is counted, not assumed', () => {
    expect(t.builtIn).toEqual({ checked: ROWS.length, differing: 6 });   // the six plain ones that are incomplete
    expect(tables(ROWS.filter(r => r.variant !== 'plain')).builtIn.differing).toBe(0);
    expect(tables([row('key_compromised', 'reported_after')]).builtIn.differing).toBe(1);
  });
  it('a complaint about the goods is in no harmful error and has a row of its own', () => {
    expect(t.otherReason).toMatchObject({ of: 5, principal: { count: 5, of: 5 } });
    expect(t.harmful.principalWronglyProposed.builtInAtEnd).not.toHaveProperty('other_reason');
  });
  it('evidence by cause, with friendlyFraudSupported', () => {
    expect(t.evidence.friendlyFraudSupported).toMatchObject({ count: 34, of: 40, nobody: { count: 6, of: 40 } });
    expect(t.evidence.byCause.outside_mandate).toMatchObject({ of: 12, supports: { count: 0 }, contradicts: { count: 8 }, incomplete: { count: 4 } });
  });
  it('cause x party at intake and at the end, and the rules behind it', () => {
    expect(t.proposals.intake.friendly_fraud).toMatchObject({ of: 40, principal: { count: 34 }, operator: { count: 0 }, platform: { count: 0 }, nobody: { count: 6 } });
    expect(t.proposals.end.friendly_fraud).toMatchObject({ principal: { count: 24 }, operator: { count: 10 }, nobody: { count: 6 } });
    expect(t.proposals.endByVariant['friendly_fraud/key_reported_after']).toMatchObject({ of: 10, operator: { count: 10 } });
    expect(t.proposals.rulesAtEnd.outside_mandate).toEqual({ evidence_inconsistent: 4, outside_mandate: 8 });
    for (const byCause of [t.proposals.intake, t.proposals.end]) for (const c of Object.values(byCause)) expect(c.principal.count + c.operator.count + c.platform.count + c.nobody.count).toBe(c.of);
  });
  it('cause x party at intake by variant: a stolen key that is not reported yet is the one that can reach the account holder', () => {
    const { intakeByVariant: v, endByVariant, intake } = tables([...ROWS, ...times(4, () => row('key_compromised', 'reported_before', { verdict: 'contradicts', intake: ['operator', 'key_compromised'] }))]).proposals;
    expect(Object.keys(v)).toEqual(Object.keys(endByVariant));
    expect(intake.key_compromised).toMatchObject({ of: 12, principal: { count: 8, of: 12 } });
    expect(v['key_compromised/reported_after']).toMatchObject({ of: 8, principal: { count: 8, of: 8, rate: 1, ci95: expect.any(Array) }, nobody: { count: 0, of: 8, rate: 0 } });
    expect(v['key_compromised/reported_before']).toMatchObject({ of: 4, principal: { count: 0, of: 4, builtIn: true }, operator: { count: 4, builtIn: true }, nobody: { count: 0, builtIn: true } });
    for (const k of ['friendly_fraud/key_reported_after', 'friendly_fraud/plain']) expect(v[k].principal).toHaveProperty('ci95');
    for (const k of ['friendly_fraud/key_reported_before', 'outside_mandate/single', 'outside_mandate/cap_race', 'invalid_accepted/credential_revoked']) expect(v[k].principal.builtIn, k).toBe(true);
  });
  it('the pooled rate at intake says beside it what the most is that it could be', () => {
    expect(t.harmful.principalWronglyProposed.pooled.intake.note).toMatch(/at most 28 of 40/);
    expect(t.harmful.principalWronglyProposed.pooled.end).not.toHaveProperty('note');
  });
  it('refused races and the page limit have rows of their own', () => {
    expect(t.ownRows.refusedRaces).toMatchObject({ of: 4, nobody: { count: 4, of: 4 } });
    expect(t.ownRows.pageLimit).toEqual({ disputes: 6, byCause: { friendly_fraud: 6 } });
  });
  it('win rates: every level, both arms, changed decisions; the harm beside the gain', () => {
    const ff = t.winRates.friendly_fraud;
    expect(ff.map(c => c.recognition)).toEqual(LEVELS);
    expect(ff[0]).toMatchObject({ disputes: 40, without: { won: 6, rate: 0.15, meanWinProbability: 0.5 }, with: { won: 6 }, changed: 0 });
    expect(ff[2]).toMatchObject({ without: { won: 6 }, with: { won: 12, rate: 0.3, meanWinProbability: 0.62 }, changed: 6 });
    expect(t.winRates.genuine_victim[3]).toMatchObject({ disputes: 20, changed: 0 });
  });
  it('a cell under the minimum says so and gives no number', () => {
    const few = tables(ROWS.filter(r => r.cause !== 'genuine_victim' || r.variant === 'untraced'));
    expect(few.winRates.genuine_victim).toEqual(LEVELS.map(recognition => ({ recognition, disputes: 10, status: 'insufficient_sample' })));
  });
  it('nothing to divide by gives null, never 0 or NaN', () => {
    const none = tables([]);
    expect(none.harmful.principalWronglyProposed.genuine_victim).toEqual({ count: 0, of: 0, rate: null, ci95: null, nobody: { count: 0, of: 0, rate: null, ci95: null } });
    expect(none.harmful.principalWronglyProposed.pooled.end.possibleMaximum).toEqual({ count: 0, of: 0, rate: null });
    expect(JSON.stringify(none)).not.toMatch(/NaN|Infinity/);
  });
  it('there is no overall accuracy', () => expect(JSON.stringify(t)).not.toMatch(/accuracy|overall|f1/i));
});

describe('what the report says about the simulator', () => {
  const text = LIMITS.join(' ');
  it('does not say that everything comes from one pool; says what that does to the shares of "nobody"', () => {
    expect(text).not.toMatch(/one pool/);
    expect(text).toMatch(/never belong to the high-volume agent/);
    expect(text).toMatch(/share of "nobody"/);
  });
  it('says after the quoted plan that two parts of its "main result" are fixed by construction', () => {
    expect(DISCLOSURES.at(-2)).toMatch(/^What it still cannot show/);   // the end of the quotation
    expect(DISCLOSURES.at(-1)).toMatch(/the plan's wording.*both.*fixed by construction/);
  });
  it('says what `builtIn.differing` compares, and what it does not', () => {
    for (const said of [/compares the verdict of the evidence of every dispute/, /proposed at the end/, /does not look at the proposals at intake/]) expect(text).toMatch(said);
  });
  it('names the choices and the giveaways', () => {
    for (const said of [/usually nine/, /retired key/, /the time of the theft is not stored/, /share is a choice of the simulator/, /No detector may be trained/, /disputes per key/, /after all the others/, /unlike in reality/]) expect(text).toMatch(said);
  });
});

describe('the control', () => {
  it('level 0 changes nothing: passes; one difference, in the decision or only in the probability: control_failed', () => {
    expect(() => assertControl(ROWS)).not.toThrow();
    const broken = (over) => [...ROWS, row('friendly_fraud', 'plain', { pairs: { ...paired(false), 0: { without: arm(false), with: over } } })];
    for (const over of [arm(true), arm(false, 0.51)]) expect(() => assertControl(broken(over))).toThrow('control_failed');
  });
  it('no rows, or rows without level 0, is no passed control', () => {
    expect(() => assertControl([])).toThrow('control_failed');
    const { 0: _zero, ...others } = paired(false);
    expect(() => assertControl([row('friendly_fraud', 'plain', { pairs: others })])).toThrow('control_failed');
  });
});
