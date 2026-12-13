// Offline replay (plan ATO-2 ruling 3): a simulator plan through the REAL ingestion on a private in-memory db; the
// capturing scorer records { raw, signal } for every scored event, and the stored score never carries raw (ruling 4).
import { describe, it, expect } from 'vitest';
import { replayPlan, REPLAY_BANDS } from '../replay.js';
import { buildDataset, planFor, syntheticSellers, ACCOUNT_TAKEOVER_TYPES } from '../datasets.js';
import { ATO_WEIGHTS, createAtoScorer } from '../../../services/ato/scoring.js';
import { SCORED_TYPES } from '../../../agents/core/account-security/features.js';
import { scoreFeatures } from '../../../agents/core/account-security/scorer.js';

const SMALL = { sellers: 8, minutes: 30, historyDays: 6 };

describe('replayPlan', () => {
  it('ingests every planned event, captures every scored event, and stores scores without raw', async () => {
    const plan = planFor(7, SMALL);
    const captured = new Map();
    const { db, results } = await replayPlan({ plan, weights: ATO_WEIGHTS, capture: (id, f) => captured.set(id, f) });
    expect(results).toEqual({ ingested: plan.events.length, duplicates: 0, rejected: 0, failed: 0 });
    const scored = plan.events.filter(e => SCORED_TYPES.has(e.type));
    expect(captured.size).toBe(scored.length);
    const stored = [...db.tables.get('auth_events').values()].map(r => r.data);
    expect(stored).toHaveLength(plan.events.length);
    for (const e of stored.filter(x => x.score)) {
      expect(e.score).not.toHaveProperty('raw');
      const recomputed = scoreFeatures(captured.get(e.eventId), ATO_WEIGHTS, REPLAY_BANDS);
      expect(e.score).toMatchObject({ value: recomputed.value, band: recomputed.band, bands: REPLAY_BANDS });
    }
    expect(db.calls).toEqual([]);   // recordCalls: false (memory stays flat on default-size replays)
  });
  it('touches nothing outside its private db (no getDbOps, no Kafka)', async () => {
    const plan = planFor(8, SMALL);
    const { db } = await replayPlan({ plan, weights: ATO_WEIGHTS });
    // risk_events is only read (the messaging-restriction feature); the private db creates a table on first access
    expect([...db.tables.keys()].sort()).toEqual(['account_change_journal', 'ato_ground_truth', 'auth_devices', 'auth_events', 'auth_sessions', 'ip_reputation', 'risk_events', 'seller_identities']);
    expect(db.tables.get('risk_events').size).toBe(0);
  });
  it('beforeIngest receives the private getDb and the ingestion (Task 13 attaches prevention here)', async () => {
    const seen = [];
    await replayPlan({ plan: planFor(9, SMALL), weights: ATO_WEIGHTS, beforeIngest: async ({ getDb, ingestion }) => { seen.push(typeof getDb().query, typeof ingestion.ingest); } });
    expect(seen).toEqual(['function', 'function']);
  });
  it('the capturing scorer scores exactly like the production scorer on every scored event of a seeded plan (fix round)', async () => {
    const plan = planFor(12, SMALL);
    const prod = createAtoScorer({ weights: ATO_WEIGHTS, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: REPLAY_BANDS.greyFrom - 1, AUTO_REJECT_MIN_RISK: REPLAY_BANDS.highFrom }) });
    const captured = new Map();
    const mismatches = [];
    let compared = 0;
    await replayPlan({
      plan, weights: ATO_WEIGHTS, capture: (id, f) => captured.set(id, f),
      beforeIngest: async ({ ingestion }) => {
        const capturing = ingestion.scorer;
        ingestion.scorer = { ...capturing, score: async (e, accountId, history) => {
          const got = await capturing.score(e, accountId, history);
          const want = await prod.score(e, accountId, history);   // both read prior state only
          compared++;
          if (JSON.stringify({ ...got, computedMs: 0 }) !== JSON.stringify({ ...want, computedMs: 0 })) mismatches.push(e.eventId);
          expect(captured.get(e.eventId).raw).toEqual(want.raw);
          return got;
        } };
      }
    });
    expect(compared).toBe(plan.events.filter(e => SCORED_TYPES.has(e.type)).length);
    expect(compared).toBeGreaterThan(50);
    expect(mismatches).toEqual([]);
  });
  it('throws replay_incomplete when an event is rejected', async () => {
    const plan = planFor(13, SMALL);
    const last = plan.events.at(-1);
    const bad = { ...plan, events: [...plan.events, { ...last, eventId: `${last.eventId}X`, sellerId: 'SLR-CAL-13-999' }] };
    await expect(replayPlan({ plan: bad, weights: ATO_WEIGHTS })).rejects.toMatchObject({ code: 'replay_incomplete' });
  });
});

describe('buildDataset', () => {
  it('is deterministic, ts-ordered, scored-only, and labels attack rows by label id (never by attack type)', async () => {
    const a = await buildDataset(11, SMALL);
    const b = await buildDataset(11, SMALL);
    expect(b).toEqual(a);
    expect(a.rows.length).toBeGreaterThan(50);
    expect(a.rows.every(r => SCORED_TYPES.has(r.type))).toBe(true);
    expect(a.rows.map(r => r.ts)).toEqual([...a.rows.map(r => r.ts)].sort());
    expect(new Set(a.labels.map(l => l.attackType))).toEqual(new Set(['credential_stuffing', ...ACCOUNT_TAKEOVER_TYPES].filter(t => !a.skipped.includes(t))));
    const labelled = a.rows.filter(r => r.labelId);
    expect(labelled.length).toBeGreaterThan(0);
    expect(labelled.every(r => a.labels.some(l => l.labelId === r.labelId))).toBe(true);
    expect(Object.keys(a.rows[0]).sort()).toEqual(['eventId', 'labelId', 'raw', 'sellerId', 'signal', 'ts', 'type']);
  });
  it('synthetic sellers are valid ids spread over the city table countries', () => {
    const s = syntheticSellers(30, 201);
    expect(s).toHaveLength(30);
    expect(new Set(s.map(x => x.sellerId)).size).toBe(30);
    expect(s[0].sellerId).toBe('SLR-CAL-201-001');
    expect(new Set(s.map(x => x.country)).size).toBeGreaterThan(5);
  });
});
