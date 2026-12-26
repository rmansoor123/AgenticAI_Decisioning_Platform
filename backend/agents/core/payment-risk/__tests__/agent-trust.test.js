// plan K2 Task 5: the agent-trust overlay is raise-only, never reaches critical by itself and never touches its input.
import { describe, it, expect } from 'vitest';
import { applyAgentOverlay, agentFeatures, normalizeAgentTrust, AGENT_FEATURES, AGENT_WEIGHTS, AGENT_REQUEST_REF_RE, UNAVAILABLE_TRUST } from '../agent-trust.js';
import { bandFor } from '../scorer.js';
import { BANDS, BAND_RANK } from '../bands.js';
import { createRng } from '../../../../services/ato/simulator/rng.js';

const B = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
const score = (value = 10, over = {}) => ({ value, band: bandFor(value, B), floors: [], factors: [{ feature: 'card_type', raw: 'debit', signal: 1, weight: 10, points: 10 }], weightsVersion: 'w', featuresVersion: 'pay-features-v1', bands: { ...B }, inputsUnavailable: [], ...over });
const trust = (over = {}) => ({ version: 'kya-verify-v1', result: 'verified', mandateCheck: 'in_scope', headroom: 0.6, operatorStanding: 'active', hijackLevel: 0, codes: ['reservation_ok'], ...over });
const deepFreeze = (o) => { for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v); return Object.freeze(o); };

describe('agent-trust files', () => {
  it('weights and floors name exactly the described features, are never negative, and no floor reaches critical', () => {
    const ids = AGENT_FEATURES.features.map(f => f.id);
    expect(AGENT_FEATURES.version).toBe('pay-agent-features-v1');
    expect(AGENT_WEIGHTS).toMatchObject({ version: 'agent-weights-v0', featuresVersion: AGENT_FEATURES.version });
    expect(AGENT_WEIGHTS.weights).toEqual({ kya_present: 0, kya_result: 40, kya_mandate_headroom: 5, kya_operator_standing: 10, kya_hijack_signal: 30 });
    expect(Object.keys(AGENT_WEIGHTS.weights)).toEqual(ids);
    const f = agentFeatures(trust());
    expect([Object.keys(f.raw), Object.keys(f.signal)]).toEqual([ids, ids]);
    expect(AGENT_WEIGHTS.floors).toEqual([{ feature: 'kya_result', rawGte: 1, band: 'high' }, { feature: 'kya_result', rawGte: 0.5, band: 'grey' }, { feature: 'kya_hijack_signal', rawGte: 2, band: 'grey' }]);
  });
  it('the reference grammar', () => {
    expect(AGENT_REQUEST_REF_RE.test('KRQ-ABCDEFGHIJKLMNOP')).toBe(true);
    for (const bad of ['KRQ-ABCDEFGHIJKLMNO', 'KRQ-ABCDEFGHIJKLMNOPA', 'KRQ-ABCDEFGHIJKLMNOQ', 'krq-ABCDEFGHIJKLMNOP', 'KRQ-ABCDEFGHIJKLMNOP\n']) expect(AGENT_REQUEST_REF_RE.test(bad), bad).toBe(false);
  });
});

describe('applyAgentOverlay', () => {
  it('a hijack level raises by its number alone, whichever signal gave it', () => {
    const raised = [0, 1, 2, 3].map(hijackLevel => applyAgentOverlay(score(10), normalizeAgentTrust(trust({ hijackLevel }))));
    expect(raised.map(r => [r.value, r.band, r.floors])).toEqual([[10, 'low', []], [20, 'low', []], [30, 'grey', ['floor:kya_hijack_signal:grey']], [40, 'grey', ['floor:kya_hijack_signal:grey']]]);
  });
  it('an ordinary verified checkout gets +0: value, band, floors and factors stay as they were', () => {
    for (const v of [0, 10, 45, 70, 90, 100]) {
      const s = score(v);
      const { agentTrust, ...rest } = applyAgentOverlay(s, trust());
      expect(rest).toEqual(s);
      expect(agentTrust).toEqual({ ...trust(), featuresVersion: 'pay-agent-features-v1', weightsVersion: 'agent-weights-v0', baseValue: v, baseBand: s.band });
    }
  });
  it.each([
    ['unverified', { result: 'unverified', headroom: null, operatorStanding: 'unknown' }, 30, 'grey', ['floor:kya_result:grey']],
    ['invalid', { result: 'invalid', headroom: null, operatorStanding: 'unknown' }, 50, 'high', ['floor:kya_result:high', 'floor:kya_result:grey']],
    ['little headroom', { headroom: 0.05 }, 13, 'low', []], ['headroom at the limit', { headroom: 0.1 }, 10, 'low', []],
    ['restricted operator', { operatorStanding: 'restricted' }, 15, 'low', []],
    ['hijack level 1', { hijackLevel: 1 }, 20, 'low', []], ['hijack level 2', { hijackLevel: 2 }, 30, 'grey', ['floor:kya_hijack_signal:grey']], ['hijack level 3', { hijackLevel: 3 }, 40, 'grey', ['floor:kya_hijack_signal:grey']]
  ])('%s', (_name, over, value, band, floors) => {
    expect(applyAgentOverlay(score(10), trust(over))).toMatchObject({ value, band, floors, agentTrust: { baseValue: 10, baseBand: 'low' } });
  });
  it('the floor alone raises the band when the points do not', () => {
    expect(applyAgentOverlay(score(0), trust({ result: 'unverified' }))).toMatchObject({ value: 20, band: 'grey' });
  });
  it('the reasons are appended behind the Payments factors', () => {
    expect(applyAgentOverlay(score(10), trust({ hijackLevel: 1 })).factors).toEqual([...score().factors, { feature: 'kya_hijack_signal', family: 'kya', raw: 1, signal: 0.3333, weight: 30, points: 10 }]);
  });
  it('raise-only over 500 random pairs; critical only when the Payments score was critical; stored value and band agree', () => {
    const rng = createRng('9311:agent-overlay');
    const r = () => rng.next();
    const pick = (list) => list[Math.floor(r() * list.length)];
    const seen = new Set();
    for (let i = 0; i < 500; i++) {
      const base = score(Math.floor(r() * 101));
      if (r() < 0.3) base.band = pick(BANDS.filter(b => BAND_RANK[b] >= BAND_RANK[base.band]));   // raised by a Payments floor
      const t = trust({ result: pick(['verified', 'unverified', 'invalid']), headroom: pick([null, 0, r(), r() / 10]), operatorStanding: pick(['active', 'restricted', 'not_active', 'unknown']), hijackLevel: pick([0, 1, 2, 3]) });
      deepFreeze(base); deepFreeze(t);
      const out = applyAgentOverlay(base, t);
      const text = JSON.stringify({ base, t });
      expect(out.value, text).toBeGreaterThanOrEqual(base.value);
      expect(out.value, text).toBeLessThanOrEqual(100);
      expect(Number.isInteger(out.value), text).toBe(true);
      expect(BAND_RANK[out.band], text).toBeGreaterThanOrEqual(BAND_RANK[base.band]);
      expect(BAND_RANK[out.band], text).toBeGreaterThanOrEqual(BAND_RANK[bandFor(out.value, B)]);
      expect(out.band === 'critical', text).toBe(base.band === 'critical');
      seen.add(`${base.band}>${out.band}`);
    }
    expect(seen).toContain('low>high');
    expect(seen).toContain('critical>critical');
  });
  it('the worst trust result stops below critical, in the value too; a critical score keeps its value', () => {
    const worst = trust({ result: 'invalid', headroom: 0, operatorStanding: 'not_active', hijackLevel: 3 });
    for (const v of [0, 40, 84]) expect(applyAgentOverlay(score(v), worst)).toMatchObject({ value: 84, band: 'high' });
    expect(applyAgentOverlay(score(90), worst)).toMatchObject({ value: 90, band: 'critical' });
  });
});

describe('normalizeAgentTrust', () => {
  it('keeps the known fields only', () => {
    expect(normalizeAgentTrust({ ...trust(), principal: 'x', raw: {} })).toEqual(trust());
    expect(normalizeAgentTrust({ ...trust(), version: undefined }).version).toBeNull();
    expect(normalizeAgentTrust(UNAVAILABLE_TRUST)).toEqual(UNAVAILABLE_TRUST);
  });
  it('a version that is no short code becomes null; the rest is kept', () => {
    for (const version of ['kya-verify-v1', 'v1.2', 'a', 'a'.repeat(40)]) expect(normalizeAgentTrust(trust({ version })).version).toBe(version);
    for (const version of ['', 'a'.repeat(41), 'Kya', '1a', 'a b', 'a\n', 'BYR-ABCDEFGHIJ', 7, null]) expect(normalizeAgentTrust(trust({ version })), String(version)).toEqual(trust({ version: null }));
  });
  it.each([
    [null], [undefined], ['verified'], [[]], [{}], [trust({ result: 'ok' })], [trust({ result: 'toString' })], [trust({ mandateCheck: 'x' })], [trust({ operatorStanding: 'constructor' })],
    [trust({ hijackLevel: 4 })], [trust({ hijackLevel: '3' })], [trust({ headroom: -0.1 })], [trust({ headroom: 1.1 })], [trust({ headroom: NaN })], [trust({ headroom: undefined })],
    [trust({ codes: 'reservation_ok' })], [trust({ codes: ['Not A Code'] })], [trust({ codes: [1] })], [trust({ codes: Object.assign(new Array(2), { 1: 'replay' }) })], [trust({ codes: new Array(1) })]
  ])('garbage is null: %#', (t) => { expect(normalizeAgentTrust(t)).toBeNull(); });
});
