// plan K3 Task 1: the three K3 stores hold exactly their fields and refuse raw identity values; the new keyed hash kinds.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher, HASH_KINDS, KEYED_HASH_RE } from '../../../../agents/core/agent-identity/hashing.js';
import { BEHAVIOUR_FEATURE_IDS, FAMILIES, behaviourFeatures, familyEvidence } from '../../../../agents/core/agent-identity/behaviour-features.js';
import { detectFarms, farmConfigOf, FARM_ID_PREFIX } from '../../../../agents/core/agent-identity/farm-detect.js';
import { reputationScore } from '../../../../agents/core/agent-identity/reputation.js';
import { rowsOf, BEHAVIOUR, FARM } from '../../../../agents/core/agent-identity/__tests__/behaviour-helpers.js';
import { createBehaviourStores, K3_STORE_FIELDS, K3_ID_FIELD } from '../stores.js';
import { KEY_FIELD_KINDS, K3_ID_PREFIXES } from '../constants.js';
import { createKyaStores, STORE_FIELDS } from '../../stores.js';
import { KYA_K3_TABLES } from '../../k3-tables.js';

const hasher = createKeyedHasher('ab'.repeat(32));
const key = (kind, v = 'x') => hasher.hash(kind, v);
const RAW_CARD = `cfp_${'abcd'.repeat(8)}`;
const id = (prefix, c = 'A') => `${prefix}${c.repeat(16)}`;
const RUN = 'KSIM-1_20261225T1000';
const TS = '2026-12-25T10:00:00.000Z';
const ID = { behaviour: id('KBV-'), campaigns: id('KFM-'), reputationEvents: id('KRE-') };
const reputation = JSON.parse(readFileSync(new URL('../../config/kya-reputation-v1.json', import.meta.url), 'utf8'));

const FIELDS = {
  behaviour: 'behaviourId requestId checkoutId ts operatorId agentId keyRef principalKey instrumentKey deviceKey destinationKey issuerRangeKey promoKey counterpartyKey amountCents units resale principalNew features families operatorReputation codes featuresVersion status model farmId decision runId simulated',
  campaigns: 'campaignId status operatorId agentIds members infrastructure families evidence crossOperatorLinks checkoutCount firstSeenAt lastSeenAt closedReason supersededBy originId pastMembers membersCut charged owedUntil version keyId runIds runId simulated',
  reputationEvents: 'eventId operatorId ts code weight sourceType sourceId version runId simulated'
};
const TABLE = { behaviour: 'kya_behaviour', campaigns: 'kya_campaigns', reputationEvents: 'kya_reputation_events' };

describe('the K3 keyed hash kinds', () => {
  const NEW = { instrument: 'kin_', device: 'kdv_', destination: 'kds_', issuer_range: 'kir_', promo: 'kpm_', counterparty: 'kcp_' };
  it.each(Object.entries(NEW))('%s is written %s + 32 letters, digit-free, and differs from the same value of another kind', (kind, prefix) => {
    expect(HASH_KINDS[kind]).toBe(prefix);
    for (const value of ['4111111111111111', '203.0.113.7', 'x']) {
      const h = key(kind, value);
      expect(h).toMatch(new RegExp(`^${prefix}[a-p]{32}$`));
      expect(h).toMatch(KEYED_HASH_RE);
      for (const other of Object.keys(HASH_KINDS).filter(k => k !== kind)) expect(key(other, value).slice(4), other).not.toBe(h.slice(4));
    }
  });
});

describe('the K3 stores', () => {
  const make = () => { const db = fakeQueryDb(); return { db, s: createBehaviourStores(() => db) }; };
  it('hold exactly their fields; anything else never reaches the database', async () => {
    const { db, s } = make();
    for (const [name, fields] of Object.entries(FIELDS)) {
      const table = TABLE[name]; const idField = K3_ID_FIELD[table];
      expect([...K3_STORE_FIELDS[table]].sort(), table).toEqual(fields.split(' ').sort());
      expect(s[name].pk).toBe(KYA_K3_TABLES[table]);
      const row = { [idField]: ID[name], runId: null, simulated: false };
      await s[name].put({ ...row, principalId: 'BYR-ABCDEFGHIJ', card: '4111111111111111', cardFingerprint: RAW_CARD, promoCode: 'prm_abcdefghijklmnop' });
      expect(await s[name].get(ID[name])).toEqual(row);
      expect(JSON.stringify([...db.tables.get(table).values()])).not.toMatch(/BYR-|4111|cfp_|prm_/);
    }
    expect(Object.values(K3_ID_PREFIXES)).toEqual(['KBV-', 'KFM-', 'KRE-']);
  });
  it('keep a full row of known shapes as it is, null where there is none', async () => {
    const { s } = make();
    const keys = Object.fromEntries(Object.entries(KEY_FIELD_KINDS).map(([f, kind]) => [f, key(kind)]));
    expect(Object.keys(keys).sort()).toEqual(['counterpartyKey', 'destinationKey', 'deviceKey', 'instrumentKey', 'issuerRangeKey', 'principalKey', 'promoKey']);
    const { raw } = behaviourFeatures({ counts: { operator_principals: 7, instrument_principals: 3 }, facts: {} });
    const row = {
      behaviourId: ID.behaviour, requestId: id('KRQ-'), checkoutId: id('CHK-'), ts: TS, operatorId: id('KOP-'), agentId: id('KAG-'), keyRef: id('KKY-'), ...keys, promoKey: null,
      amountCents: 1250, units: 2, resale: true, principalNew: false, features: raw, families: familyEvidence(raw, BEHAVIOUR), codes: ['counts_invalid'], featuresVersion: 'kya-behaviour-v2', status: 'partial',
      model: { status: 'unavailable', score: null, band: null, version: null }, farmId: ID.campaigns, decision: { base: 'allow', would: 'stepup', raised: false, mode: 'shadow', reasons: ['kya_farm_would_raise'] },
      runId: RUN, simulated: true
    };
    await s.behaviour.put(row);
    expect(await s.behaviour.get(ID.behaviour)).toEqual(row);
    await s.behaviour.put({ ...row, model: { status: 'ok', score: 0.42, band: 'grey', version: 'kya-risk-v1' }, runId: 'KEVAL-3101' });
  });
  it('keep a farm as detectFarms returns it, with what the job adds, and a reputation event', async () => {
    const { s } = make();
    const rows = rowsOf('f', 16, (i) => ({ principal: `p${i % 8}`, instrument: `i${Math.floor(i / 8)}`, device: `d${i % 8}`, counterparty: 'c', resale: true }), { operator: id('KOP-'), runId: RUN })
      .map(r => ({ ...r, agentId: id('KAG-') }));
    const [farm] = detectFarms({ rows, config: farmConfigOf(FARM, BEHAVIOUR), nowIso: rows.at(-1).ts }).farms;
    expect(farm.campaignId.startsWith(FARM_ID_PREFIX)).toBe(true);
    const row = { ...farm, status: 'CLOSED', closedReason: 'superseded', supersededBy: id('KFM-', 'B'), keyId: hasher.keyId };
    await s.campaigns.put(row);
    expect(await s.campaigns.get(farm.campaignId)).toEqual(row);
    for (const sourceId of [farm.campaignId, id('KVR-'), id('KRQ-'), `RE-${id('KYA-')}`, `PDS-${'abcd'.repeat(5)}`]) {
      const event = { eventId: ID.reputationEvents, operatorId: id('KOP-'), ts: TS, code: 'rep_farm_active', weight: 40, sourceType: 'campaign', sourceId, version: 'kya-reputation-v1', runId: null, simulated: false };
      await s.reputationEvents.put(event);
      expect(await s.reputationEvents.get(ID.reputationEvents)).toEqual(event);
    }
  });
  it.each([
    // stored before the review, each of them
    ['behaviour', { amountCents: 4111111111111111 }],
    ['behaviour', { codes: ['4111 1111 1111 1111'] }],
    ['behaviour', { codes: ['4111-1111-1111-1111'] }],
    ['behaviour', { codes: ['SAVE20'] }],
    ['behaviour', { features: { x: 'jane@example.com' } }],
    ['behaviour', { features: { p: 'fp-9a8b7c' } }],
    ['behaviour', { agentId: '2001:db8::1' }],
    ['behaviour', { keyRef: 'byr-abcdefghij' }],
    // keys
    ['behaviour', { principalKey: 'BYR-ABCDEFGHIJ' }],
    ['behaviour', { principalKey: `kpr_${'a'.repeat(31)}` }],
    ['behaviour', { principalKey: `kin_${'a'.repeat(32)}` }],
    ['behaviour', { instrumentKey: RAW_CARD }],
    ['behaviour', { deviceKey: `dv_${'a'.repeat(24)}` }],
    ['behaviour', { counterpartyKey: 'shop-1' }],
    // ids, numbers, vocabularies, sub-fields
    ['behaviour', { behaviourId: 'KBV-short' }],
    ['behaviour', { requestId: 'jane' }],
    ['behaviour', { checkoutId: id('KRQ-') }],
    ['behaviour', { operatorId: 'jane' }],
    ['behaviour', { farmId: 'jane' }],
    ['behaviour', { runId: 'byr-abcdefghij' }],
    ['behaviour', { ts: 'yesterday' }],
    ['behaviour', { amountCents: 12.5 }],
    ['behaviour', { amountCents: -1 }],
    ['behaviour', { units: 1000000 }],
    ['behaviour', { resale: 'high' }],
    ['behaviour', { principalNew: 'jane' }],
    ['behaviour', { features: { agent_burst: 'x' } }],
    ['behaviour', { features: { agent_burst: 4111111111111111 } }],
    ['behaviour', { features: { email_share: 1 } }],
    ['behaviour', { features: ['jane'] }],
    ['behaviour', { families: { laundering: { value: 1, met: true } } }],
    ['behaviour', { families: { testing: { value: 1, met: true, note: 'jane' } } }],
    ['behaviour', { families: { testing: { value: 2, met: true } } }],
    ['behaviour', { families: { scalping: { value: 1, met: false, groupUnknown: 'jane' } } }],
    ['behaviour', { featuresVersion: 'jane@example.com' }],
    ['behaviour', { status: 'jane' }],
    ['behaviour', { model: { status: 'ok', note: 'jane' } }],
    ['behaviour', { model: { band: 'jane' } }],
    ['behaviour', { model: { score: 4111111111111111 } }],
    ['behaviour', { model: { version: 'SAVE20' } }],
    ['behaviour', { decision: { base: 'jane' } }],
    ['behaviour', { decision: { mode: 'jane' } }],
    ['behaviour', { decision: { reasons: ['4111111111111111'] } }],
    ['behaviour', { decision: { who: 'jane' } }],
    ['behaviour', { decision: { reasons: ['jane'] } }],
    ['behaviour', { codes: ['jane'] }],
    ['behaviour', { operatorReputation: 1.1 }],
    ['reputationEvents', { sourceType: 'jane' }],
    ['campaigns', { members: ['BYR-ABCDEFGHIJ'] }],
    ['campaigns', { members: 'kpr' }],
    ['campaigns', { agentIds: ['jane'] }],
    ['campaigns', { infrastructure: [{ kind: 'instrument', key: RAW_CARD }] }],
    ['campaigns', { infrastructure: [{ kind: 'device', key: key('instrument') }] }],
    ['campaigns', { infrastructure: [{ kind: 'device', key: key('device'), label: 'jane' }] }],
    ['campaigns', { infrastructure: [{ kind: 'principal', key: key('principal') }] }],
    ['campaigns', { infrastructure: [key('device')] }],
    ['campaigns', { families: ['jane'] }],
    ['campaigns', { evidence: { card: 1 } }],
    ['campaigns', { evidence: { features: { email: 'jane' } } }],
    ['campaigns', { evidence: { families: { testing: 'jane' } } }],
    ['campaigns', { evidence: { families: { testing: 1 } } }],
    ['campaigns', { evidence: { families: { testing: { pattern: 'jane' } } } }],
    ['campaigns', { evidence: { families: { testing: { pattern: 0, values: { email: 1 } } } } }],
    ['campaigns', { evidence: { families: { testing: { pattern: 0, values: { declined_share: 'jane' } } } } }],
    ['campaigns', { status: 'jane' }],
    ['campaigns', { closedReason: 'jane' }],
    ['campaigns', { checkoutCount: 4111111111111111 }],
    ['campaigns', { keyId: 'jane' }],
    ['campaigns', { runIds: ['not a run'] }],
    ['campaigns', { runIds: [RUN, 'KSIM-2_20261225T1000'], runId: RUN }],
    ['campaigns', { runIds: [RUN], runId: 'KSIM-2_20261225T1000' }],
    ['campaigns', { runIds: [RUN] }],
    ['campaigns', { runIds: [], runId: RUN }],
    ['reputationEvents', { code: 'rep_other' }],
    ['reputationEvents', { sourceType: 'Jane Doe' }],
    ['reputationEvents', { sourceId: RAW_CARD }],
    ['reputationEvents', { sourceId: 'prm_abcdefghijklmnop' }],
    ['reputationEvents', { sourceId: 'jane' }],
    ['reputationEvents', { weight: 4111111111111111 }]
  ])('%s refuses %o with field_invalid', async (name, fields) => {
    const { db, s } = make();
    const err = await s[name].put({ [K3_ID_FIELD[TABLE[name]]]: ID[name], ...fields }).then(() => null, e => e);
    expect(err?.code).toBe('field_invalid');
    expect(err.message).toBe('field_invalid');   // never the refused value
    expect(db.tables.get(TABLE[name])?.size ?? 0).toBe(0);
  });
  it('the reputation summary on an operator row is what reputationScore says, and nothing else', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    const { state, score, reasons } = reputationScore({ events: [{ code: 'rep_farm_active', ts: TS }], attributable: 40, nowIso: TS, config: reputation });
    const summary = { state, score, reasons, version: reputation.version, computedAt: TS };
    for (const value of [summary, { state: 'unrated', score: null, reasons: [], version: reputation.version, computedAt: TS }, null]) {
      await s.operators.put({ operatorId: 'o', reputation: value });
      expect((await s.operators.get('o')).reputation).toEqual(value);
    }
    for (const bad of ['jane', [], { ...summary, note: 'jane' }, { ...summary, state: 'bad' }, { ...summary, score: 101 }, { ...summary, version: 'SAVE20' }, { ...summary, computedAt: 'now' },
      { ...summary, reasons: [{ code: 'rep_other', points: 1, count: 1 }] }, { ...summary, reasons: [{ code: 'rep_farm_active', points: 1, count: 1, who: 'jane' }] }, { ...summary, reasons: [{ code: 'rep_farm_active', points: 'x', count: 1 }] }]) {
      await expect(s.operators.put({ operatorId: 'x', reputation: bad }), JSON.stringify(bad)).rejects.toMatchObject({ code: 'field_invalid', message: 'field_invalid' });
    }
    expect(await s.operators.get('x')).toBeNull();
  });
  it('takes every feature and family id of the core', async () => {
    const { s } = make();
    await s.behaviour.put({ behaviourId: ID.behaviour, features: Object.fromEntries(BEHAVIOUR_FEATURE_IDS.map(f => [f, 1])), families: Object.fromEntries(FAMILIES.map(f => [f, { value: 0, met: false }])) });
  });
  it('kya_operators holds the reputation summary; kya_requests only the keyed hash of a promo code', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    expect(STORE_FIELDS.kya_operators).toContain('reputation');
    await s.requests.put({ requestId: 'r', promoKey: key('promo'), promoCode: 'prm_abcdefghijklmnop' });
    expect((await s.requests.get('r'))).toEqual({ requestId: 'r', promoKey: key('promo'), runId: null, simulated: false });
    await s.requests.put({ requestId: 'n', promoKey: null });
    expect((await s.requests.get('n')).promoKey).toBeNull();
    for (const promoKey of ['prm_abcdefghijklmnop', key('device'), `kpm_${'a'.repeat(31)}`, 7]) await expect(s.requests.put({ requestId: 'bad', promoKey }), String(promoKey)).rejects.toMatchObject({ code: 'kya_row_value_invalid' });
  });
  it('count an operator\'s rows since a time: by the database where it can, else over the rows', async () => {
    const { db, s } = make(); const operatorId = id('KOP-');
    const put = (n, ts, op = operatorId) => s.behaviour.put({ behaviourId: `KBV-${String.fromCharCode(65 + n).repeat(16)}`, operatorId: op, ts });
    await put(0, '2026-12-01T00:00:00.000Z'); await put(1, '2026-12-02T00:00:00.000Z'); await put(2, '2026-12-03T00:00:00.000Z'); await put(3, '2026-12-03T00:00:00.000Z', 'KOP-PPPPPPPPPPPPPPPP');
    expect(await s.behaviour.countByOperatorSince(operatorId, '2026-12-02T00:00:00.000Z')).toBe(2);
    const calls = []; db.raw = async (...a) => { calls.push(a); return [{ n: 7 }]; };
    expect(await s.behaviour.countByOperatorSince(operatorId, '2026-12-02T00:00:00.000Z')).toBe(7);
    expect(calls).toEqual([["SELECT COUNT(*)::int AS n FROM kya_behaviour WHERE data->>'operatorId' = ? AND data->>'ts' >= ?", [operatorId, '2026-12-02T00:00:00.000Z']]]);
    db.raw = async () => [];
    await expect(s.behaviour.countByOperatorSince(operatorId, '2026-12-02T00:00:00.000Z')).rejects.toMatchObject({ code: 'kya_query_invalid' });
    await expect(s.behaviour.countByOperatorSince('', 'x')).rejects.toMatchObject({ code: 'kya_query_invalid' });
  });
  it('count the rows with a value, and ask whether a run has any: one bounded query', async () => {
    const { db, s } = make(); const put = (n, runId) => s.behaviour.put({ behaviourId: `KBV-${n.repeat(16)}`, ts: '2026-12-01T00:00:00.000Z', status: 'ok', runId, simulated: runId !== null });
    await put('A', RUN); await put('B', RUN); await put('C', null);
    expect([await s.behaviour.countWhere('status', 'ok'), await s.behaviour.countWhere('status', 'partial')]).toEqual([3, 0]);
    db.calls.length = 0;
    expect([await s.behaviour.hasRun(RUN), await s.behaviour.hasRun('KSIM-1_20260101T0000')]).toEqual([true, false]);
    expect(db.calls.map(c => [c.where, c.limit])).toEqual([["data->>'runId' = ?", 1], ["data->>'runId' = ?", 1]]);
    await expect(s.behaviour.hasRun(null)).rejects.toMatchObject({ code: 'kya_query_invalid' });
    const calls = []; db.raw = async (...a) => { calls.push(a); return [{ n: 7 }]; };
    expect(await s.behaviour.countWhere('status', 'ok')).toBe(7);
    expect(calls).toEqual([["SELECT COUNT(*)::int AS n FROM kya_behaviour WHERE data->>'status' = ?", ['ok']]]);
    db.raw = async () => [];
    await expect(s.behaviour.countWhere('status', 'ok')).rejects.toMatchObject({ code: 'kya_query_invalid' });
  });
  it('the rows of one run, or the live ones, since a time; the runs that have any', async () => {
    const db = fakeQueryDb(); const { behaviour } = createBehaviourStores(() => db);
    const put = (n, ts, runId) => behaviour.put({ behaviourId: id('KBV-', n), operatorId: op, ts, runId, simulated: runId !== null });
    const [op, OTHER] = [`KOP-${'A'.repeat(16)}`, `KOP-${'B'.repeat(16)}`];
    await put('A', TS, RUN); await put('B', TS, null); await put('C', TS, 'KEVAL-9'); await put('D', '2026-12-01T10:00:00.000Z', 'KSIM-2_20261201T1000'); await put('E', TS, null);
    const ids = async (runId, limit = 10) => { const { rows, truncated } = await behaviour.listByOperatorInRun(op, runId, '2026-12-20T00:00:00.000Z', limit); return [rows.map(r => r.behaviourId.at(-1)).sort().join(''), truncated]; };
    expect([await ids(null), await ids(null, 1), await ids(RUN)]).toEqual([['BE', false], ['E', true], ['A', false]]);
    await db.insert('kya_behaviour', 'behaviour_id', 'x', { behaviourId: 'x', operatorId: op, ts: TS, runId: RUN, simulated: false });   // a run's row that says it is real is nobody's live row
    expect(await ids(null)).toEqual(['BE', false]);
    db.tables.get('kya_behaviour').delete('x');
    expect(await behaviour.runIdsSince('2026-12-20T00:00:00.000Z')).toEqual(['KEVAL-9', RUN]);
    const asked = []; db.raw = async (sql, params) => { asked.push([sql, params]); return [{ run: RUN }, { run: null }]; };
    expect(await behaviour.runIdsSince(TS)).toEqual([RUN]);
    expect(asked).toEqual([["SELECT DISTINCT data->>'runId' AS run FROM kya_behaviour WHERE data->>'simulated' = ? AND data->>'ts' >= ?", ['true', TS]]]);
    await expect(behaviour.runIdsSince('x')).rejects.toMatchObject({ code: 'kya_query_invalid' });
    expect((await behaviour.listByOperatorInRun(OTHER, RUN, '2026-12-20T00:00:00.000Z', 10)).rows).toEqual([]);
    for (const [o, r] of [['', RUN], [op, '']]) await expect(behaviour.listByOperatorInRun(o, r, TS, 1)).rejects.toMatchObject({ code: 'kya_query_invalid' });
  });
  it('operatorIdsSince: the operators of a run (or live) in pages, from an id on', async () => {
    const db = fakeQueryDb(); const { behaviour } = createBehaviourStores(() => db); const op = (c) => `KOP-${c.repeat(16)}`; const since = '2026-12-20T00:00:00.000Z';
    const rows = [['A', RUN], ['B', RUN], ['B', RUN], ['C', RUN], ['D', null], ['E', RUN, '2026-12-01T10:00:00.000Z']];
    for (const [i, [c, runId, ts = TS]] of rows.entries()) await db.insert('kya_behaviour', 'behaviour_id', String(i), { operatorId: op(c), ts, runId, simulated: runId !== null });
    await db.insert('kya_behaviour', 'behaviour_id', 'odd', { operatorId: op('F'), ts: TS, runId: RUN, simulated: false });
    expect(await behaviour.operatorIdsSince(RUN, since)).toEqual({ ids: [op('A'), op('B'), op('C'), op('F')], next: null });
    expect(await behaviour.operatorIdsSince(null, since)).toEqual({ ids: [op('D')], next: null });
    expect(await behaviour.operatorIdsSince(RUN, since, { max: 2 })).toEqual({ ids: [op('A'), op('B')], next: op('C') });
    expect(await behaviour.operatorIdsSince(RUN, since, { from: op('B'), max: 2 })).toEqual({ ids: [op('B'), op('C')], next: op('F') });
    const asked = []; db.raw = async (sql, params) => { asked.push([sql, params]); return [{ operator: op('B') }, { operator: op('C') }]; };
    expect(await behaviour.operatorIdsSince(null, TS, { from: op('B'), max: 1 })).toEqual({ ids: [op('B')], next: op('C') });
    await behaviour.operatorIdsSince(RUN, TS);
    expect(asked).toEqual([
      ["SELECT DISTINCT data->>'operatorId' AS operator FROM kya_behaviour WHERE data->>'simulated' = ? AND data->>'ts' >= ? AND data->>'operatorId' >= ? AND data->>'runId' IS NULL ORDER BY 1 LIMIT ?", ['false', TS, op('B'), 2]],
      ["SELECT DISTINCT data->>'operatorId' AS operator FROM kya_behaviour WHERE data->>'runId' = ? AND data->>'ts' >= ? ORDER BY 1 LIMIT ?", [RUN, TS, 2001]]
    ]);
    await expect(behaviour.operatorIdsSince('', TS)).rejects.toMatchObject({ code: 'kya_query_invalid' });
  });
  it('listWhereIn: the rows with one of the values, a chunk per query', async () => {
    const db = fakeQueryDb(); const { campaigns } = createBehaviourStores(() => db); const op = (c) => `KOP-${c.repeat(16)}`;
    for (const c of 'ABCD') await campaigns.put({ campaignId: id('KFM-', c), operatorId: op(c), originId: id('KFM-', 'P'), pastMembers: [key('principal')] });
    expect((await campaigns.listWhereIn('operatorId', [op('A'), op('C'), op('D')], { chunk: 2 })).map(c => c.campaignId.at(-1)).sort()).toEqual(['A', 'C', 'D']);
    expect(db.calls.filter(c => c.op === 'query').map(c => c.params.length)).toEqual([2, 1]);
    expect(await campaigns.listWhereIn('operatorId', [])).toEqual([]);
    await expect(campaigns.listWhereIn('operatorId', [''])).rejects.toMatchObject({ code: 'kya_query_invalid' });
    for (const bad of [{ originId: 'KFM-1' }, { pastMembers: [key('device')] }]) await expect(campaigns.put({ campaignId: id('KFM-'), ...bad })).rejects.toMatchObject({ code: 'field_invalid' });
  });
});
