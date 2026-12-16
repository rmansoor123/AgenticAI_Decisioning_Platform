// R7: offline replay through the REAL ingestion on a private in-memory db; capture is exactly the production scoring path.
import { describe, it, expect } from 'vitest';
import { planFor, buildDataset } from '../datasets.js';
import { replayPaymentsPlan } from '../replay.js';
import { EVAL_SECRET } from '../seeds.js';
import { PAYMENTS_WEIGHTS } from '../../../services/payments/scoring.js';
import { CHECKOUT_TOPIC } from '../../../services/payments/constants.js';

const SMALL = { buyers: 60, merchants: 6, minutes: 30, historyDays: 3 };

describe('replayPaymentsPlan', () => {
  it('ingests every event (nothing rejected) and scores every checkout', async () => {
    const { plan, fixture } = planFor(1101, SMALL);
    const { db, results } = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows });
    expect(results.rejected + results.failed).toBe(0);
    expect(db.tables.get('pay_scores').size).toBe(plan.counts.checkouts);
    expect(db.tables.get('risk_events')?.size ?? 0).toBe(0);   // replays never write risk events
  });
  it('the capturing scorer stores the same scores as the production scorer (parity)', async () => {
    const { plan, fixture } = planFor(1102, SMALL);
    const a = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows });
    const seen = new Map();
    const b = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, capture: (id, f) => seen.set(id, f) });
    const scores = (db) => [...db.tables.get('pay_scores').values()].map(r => [r.data.checkoutId, r.data.value, r.data.band]).sort();
    expect(scores(b.db)).toEqual(scores(a.db));
    expect(seen.size).toBe(plan.counts.checkouts);
  });
  it('dataset rows carry patterns, personas and the linkage signal (not vacuous)', async () => {
    const ds = await buildDataset(1103, SMALL);
    expect(ds.rows.length).toBeGreaterThan(100);
    expect(new Set(ds.rows.filter(r => r.pattern).map(r => r.pattern)).size).toBe(6);
    expect(ds.rows.some(r => r.pattern === 'ato_linked_spend' && r.raw.ato_linked_ip === 1)).toBe(true);
    expect(ds.rows.filter(r => !r.pattern).every(r => typeof r.persona === 'string')).toBe(true);
    const { plan } = planFor(1103, SMALL);
    expect(ds.rows.length).toBe(plan.events.filter(e => e.topic === CHECKOUT_TOPIC).length);
  });
});
