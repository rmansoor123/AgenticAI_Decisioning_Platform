// A10 + controller amendments: every planned event passes the real normalisers and the PAN guard on several seeds;
// no id or vocabulary encodes a pattern; ground truth lives only in the plan's labels; the label store validates.
import { describe, it, expect } from 'vitest';
import { planRun, PATTERNS } from '../simulator/plan.js';
import { PaymentsGroundTruthStore, GROUND_TRUTH_TABLE } from '../simulator/ground-truth-store.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { normalizeCheckoutEvent, normalizeIssuerEvent } from '../../../agents/core/payment-risk/event-schema.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, ACCOUNT_FIELD } from '../constants.js';

const hasher = createKeyedHasher('ef'.repeat(32));
const MERCHANTS = Array.from({ length: 8 }, (_, i) => `SLR-V${String.fromCharCode(65 + i)}`);
const LINKED = [{ ip: '198.19.4.7', networkType: 'hosting', country: 'NL' }, { ip: '198.18.2.2', networkType: 'vpn', country: 'DE' }];
const run = (seed, over = {}) => planRun({ runId: `PSIM-${seed}-20261210T1200`, seed, hasher, merchants: MERCHANTS, buyers: 120, anchorMs: Date.parse('2026-12-10T12:00:00.000Z'), minutes: 90, historyDays: 10, atoLinked: LINKED, ...over });

describe('simulator plan validity', () => {
  for (const seed of [1, 29, 314]) {
    it(`seed ${seed}: zero rejections by the real normalisers and the PAN guard`, () => {
      const p = run(seed);
      let checkouts = 0; let issuers = 0;
      for (const e of p.events) {
        expect(findPanLike(e.value), e.value.eventId).toBeNull();
        if (e.topic === CHECKOUT_TOPIC) { checkouts++; const r = normalizeCheckoutEvent(e.value, { accountField: ACCOUNT_FIELD }); expect(r.ok, `${e.value.eventId}:${r.reason}`).toBe(true); }
        else { issuers++; const r = normalizeIssuerEvent(e.value, { accountField: ACCOUNT_FIELD }); expect(r.ok, `${e.value.eventId}:${r.reason}`).toBe(true); }
      }
      expect(checkouts).toBeGreaterThan(200);
      expect(issuers).toBe(checkouts);
      expect(p.labels.length).toBeGreaterThan(5);
    });
    it(`seed ${seed}: no id or vocabulary value encodes a pattern; events carry no label fields`, () => {
      const p = run(seed);
      const strings = [];
      const walk = (v) => { if (typeof v === 'string') strings.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
      p.events.forEach(e => walk(e.value));
      const words = [...PATTERNS, 'probe', 'enum', 'taker', 'mule', 'linked', 'label', 'ground'];   // hash bodies use letters a-p only, so these cannot occur by chance
      for (const s of new Set(strings)) for (const w of words) expect(s.toLowerCase(), `${s} ~ ${w}`).not.toContain(w);
      const keys = new Set(p.events.flatMap(e => Object.keys(e.value)));
      for (const k of ['pattern', 'label', 'labelId', 'checkoutIds', 'groundTruth', 'persona']) expect(keys.has(k)).toBe(false);
      expect(p.labels.every(l => PATTERNS.includes(l.pattern))).toBe(true);
    });
  }
  it('the ground-truth store validates labels and writes only to its table', async () => {
    const p = run(5);
    const rows = [];
    const store = new PaymentsGroundTruthStore({ getDb: () => ({ insert: async (t, k, id, row) => rows.push([t, k, id, row]) }) });
    await store.record(p.labels[0]);
    expect(rows).toEqual([[GROUND_TRUTH_TABLE, 'label_id', p.labels[0].labelId, p.labels[0]]]);
    await expect(store.record({ ...p.labels[0], pattern: 'nope' })).rejects.toMatchObject({ code: 'invalid_label' });
    await expect(store.record({ ...p.labels[0], checkoutIds: [] })).rejects.toMatchObject({ code: 'invalid_label' });
    await expect(store.record({ ...p.labels[0], simulated: false })).rejects.toMatchObject({ code: 'invalid_label' });
  });
});
