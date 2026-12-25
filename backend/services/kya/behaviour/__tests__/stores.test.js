// plan K3 Task 1: the three K3 stores hold exactly their fields and refuse raw identity values; the new keyed hash kinds.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher, HASH_KINDS, KEYED_HASH_RE } from '../../../../agents/core/agent-identity/hashing.js';
import { createBehaviourStores, K3_STORE_FIELDS, K3_ID_FIELD } from '../stores.js';
import { KEY_FIELD_KINDS, K3_ID_PREFIXES } from '../constants.js';
import { createKyaStores, STORE_FIELDS } from '../../stores.js';
import { KYA_K3_TABLES } from '../../k3-tables.js';

const hasher = createKeyedHasher('ab'.repeat(32));
const key = (kind, v = 'x') => hasher.hash(kind, v);
const RAW_CARD = `cfp_${'abcd'.repeat(8)}`;

const FIELDS = {
  behaviour: 'behaviourId requestId checkoutId ts operatorId agentId keyRef principalKey instrumentKey deviceKey destinationKey issuerRangeKey promoKey counterpartyKey amountCents units resale principalNew features families codes featuresVersion status model farmId decision runId simulated',
  campaigns: 'campaignId status operatorId agentIds members infrastructure families evidence crossOperatorLinks checkoutCount firstSeenAt lastSeenAt closedReason supersededBy version keyId runIds runId simulated',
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
      const row = { [idField]: `id-${name}`, runId: null, simulated: false };
      await s[name].put({ ...row, principalId: 'BYR-ABCDEFGHIJ', card: '4111111111111111', cardFingerprint: RAW_CARD, promoCode: 'prm_abcdefghijklmnop' });
      expect(await s[name].get(`id-${name}`)).toEqual(row);
      expect(JSON.stringify([...db.tables.get(table).values()])).not.toMatch(/BYR-|4111|cfp_|prm_/);
    }
    expect(Object.values(K3_ID_PREFIXES)).toEqual(['KBV-', 'KFM-', 'KRE-']);
  });
  it('keep a row of keyed values as it is, null where there is none', async () => {
    const { s } = make();
    const keys = Object.fromEntries(Object.entries(KEY_FIELD_KINDS).map(([f, kind]) => [f, key(kind)]));
    expect(Object.keys(keys).sort()).toEqual(['counterpartyKey', 'destinationKey', 'deviceKey', 'instrumentKey', 'issuerRangeKey', 'principalKey', 'promoKey']);
    const row = { behaviourId: 'KBV-A', ts: '2026-12-25T10:00:00.000Z', ...keys, promoKey: null, amountCents: 1250, features: { principals_per_device: 3, declined_share: null }, runId: 'KSIM-1_20261225T1000', simulated: true };
    await s.behaviour.put(row);
    expect(await s.behaviour.get('KBV-A')).toEqual(row);
    const farm = { campaignId: 'KFM-A', members: [key('principal', 'a'), key('principal', 'b')], infrastructure: [{ kind: 'device', key: key('device') }, key('instrument')], runIds: ['KSIM-1_20261225T1000'], runId: null, simulated: true };
    await s.campaigns.put(farm);
    expect(await s.campaigns.get('KFM-A')).toEqual(farm);
  });
  it.each([
    ['behaviour', { principalKey: 'BYR-ABCDEFGHIJ' }],
    ['behaviour', { principalKey: `kpr_${'a'.repeat(31)}` }],
    ['behaviour', { principalKey: `kpr_${'a'.repeat(31)}1` }],
    ['behaviour', { principalKey: `kin_${'a'.repeat(32)}` }],
    ['behaviour', { instrumentKey: RAW_CARD }],
    ['behaviour', { deviceKey: `dv_${'a'.repeat(24)}` }],
    ['behaviour', { counterpartyKey: 'shop-1' }],
    ['behaviour', { codes: [RAW_CARD] }],
    ['behaviour', { features: { nested: { [RAW_CARD]: 1 } } }],
    ['behaviour', { decision: { reasons: ['4111111111111111'] } }],
    ['behaviour', { agentId: RAW_CARD }],
    ['campaigns', { members: ['BYR-ABCDEFGHIJ'] }],
    ['campaigns', { members: 'kpr' }],
    ['campaigns', { infrastructure: [{ kind: 'instrument', key: RAW_CARD }] }],
    ['campaigns', { infrastructure: ['203.0.113.7'] }],
    ['campaigns', { evidence: { card: RAW_CARD } }],
    ['campaigns', { runIds: ['not a run'] }],
    ['reputationEvents', { sourceId: RAW_CARD }],
    ['reputationEvents', { sourceId: 'prm_abcdefghijklmnop' }]
  ])('%s refuses a raw value with field_invalid: %o', async (name, fields) => {
    const { db, s } = make();
    const err = await s[name].put({ [K3_ID_FIELD[TABLE[name]]]: 'id', ...fields }).then(() => null, e => e);
    expect(err?.code).toBe('field_invalid');
    expect(err.message).toBe('field_invalid');   // never the refused value
    expect(db.tables.get(TABLE[name])?.size ?? 0).toBe(0);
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
});
