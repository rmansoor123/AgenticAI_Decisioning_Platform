// plan K1 Task 5 (R8, ruling 15): every table is written with its fixed field list — a raw principal id, a legal name or a
// private-key member never reaches db_ops; JWKs are stored as { kty, crv, x }; reads are exhaustive or ts-bounded.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKyaStores, createCheckoutRead, whitelistRow, STORE_FIELDS, KyaStore } from '../stores.js';
import { KYA_TABLES, KYA_K2_TABLES } from '../tables.js';
import { KYA_K4_TABLES } from '../k4-tables.js';
import { db_ops_pg } from '../../../shared/common/database-pg.js';

describe('KYA stores', () => {
  it('cover the six K1 registry/log tables, the three K2 tables and the K4 one (ground truth has its own module, simulator only)', () => {
    expect(Object.keys(STORE_FIELDS).sort()).toEqual([...Object.keys(KYA_TABLES).filter(t => t !== 'kya_ground_truth'), ...Object.keys(KYA_K2_TABLES), ...Object.keys(KYA_K4_TABLES)].sort());
    for (const fields of Object.values(STORE_FIELDS)) { expect(fields).toContain('runId'); expect(fields).toContain('simulated'); }
  });
  it('drop anything outside the field list, and the private member of a JWK', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    await s.keys.put({ keyId: 'kid', keyRef: 'KKY-A', publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'X', d: 'SECRET' }, privateKey: 'pem', status: 'active', runId: 'R', simulated: true });
    expect(await s.keys.get('kid')).toEqual({ keyId: 'kid', keyRef: 'KKY-A', publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'X' }, status: 'active', runId: 'R', simulated: true });
    await s.operators.put({ operatorId: 'KOP-A', status: 'pending', legalName: 'Northwind', legalNameHash: 'kln_x', registryNumber: 'SR-1', runId: null, simulated: false });
    expect(JSON.stringify(await s.operators.get('KOP-A'))).not.toMatch(/Northwind|SR-1/);
    expect(whitelistRow('kya_principal_credentials', { credentialId: 'KPC-A', principalId: 'BYR-ABCDEFGHIJ', principalHash: 'kpr_x' })).toEqual({ credentialId: 'KPC-A', principalHash: 'kpr_x' });
    expect(whitelistRow('kya_requests', { requestId: 'KRQ-A', body: '{}', ip: '1.2.3.4', nonce: 'n', codes: [] })).toEqual({ requestId: 'KRQ-A', codes: [] });
    expect(() => whitelistRow('pay_checkouts', {})).toThrow(/kya_table_unknown/);
  });
  it('update never inserts; listWhere and listByRun are exhaustive; listSince is ts-bounded and flags truncation', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    await s.agents.update({ agentId: 'KAG-NONE', status: 'active', runId: null, simulated: false });
    expect(await s.agents.get('KAG-NONE')).toBeNull();
    for (let i = 0; i < 1500; i++) await s.agents.put({ agentId: `KAG-${i}`, operatorId: 'KOP-A', status: 'active', runId: 'R1', simulated: true });
    expect((await s.agents.listWhere('operatorId', 'KOP-A')).length).toBe(1500);
    expect((await s.agents.listByRun('R1')).length).toBe(1500);
    for (let i = 0; i < 5; i++) await s.requests.put({ requestId: `KRQ-${i}`, ts: `2026-12-21T12:0${i}:00.000Z`, verdict: 'verified', codes: [] });
    expect(await s.requests.listSince('2026-12-21T12:02:00.000Z', 2)).toMatchObject({ truncated: true });
    expect((await s.requests.listSince('2026-12-21T12:02:00.000Z', 10)).rows.length).toBe(3);
    expect(() => s.agents.listWhere("x' OR 1=1 --", 'a')).toThrow(/invalid field name/);
  });
  it('the lists of one subject take an equality filter on a fixed field; the limit then counts matching rows only', async () => {
    const db = fakeQueryDb(); const { verifications: v } = createKyaStores({ getDb: () => db });
    const since = '2026-12-24T10:00:00.000Z';
    for (let i = 0; i < 6; i++) await v.put({ verificationId: `KVR-${i}`, operatorId: 'KOP-A', agentId: 'KAG-A', ts: `2026-12-24T10:0${i}:00.000Z`, result: i < 2 ? 'invalid' : 'verified' });
    for (const [method, id] of [['listByOperatorSince', 'KOP-A'], ['listByAgentSince', 'KAG-A']]) {
      const { rows, truncated } = await v[method](id, since, 2, { where: { result: 'invalid' } });
      expect([rows.map(r => r.verificationId).sort(), truncated], method).toEqual([['KVR-0', 'KVR-1'], false]);
      expect((await v[method](id, since, 1, { where: { result: 'invalid' } })).truncated, method).toBe(true);
      expect((await v[method](id, since, 2)).truncated, method).toBe(true);
    }
    db.calls.length = 0;
    for (const where of [{ codes: 'x' }, { "result' OR 1=1 --": 'x' }, { constructor: 'x' }, { result: '' }, { result: null }]) await expect(v.listByOperatorSince('KOP-A', since, 2, { where }), JSON.stringify(where)).rejects.toMatchObject({ code: 'kya_query_invalid' });
    expect(db.calls).toEqual([]);
  });
  it('an update the db reports as matching no row is an error', async () => {
    const reply = { changes: 0 };
    const s = createKyaStores({ getDb: () => ({ ...fakeQueryDb(), update: async () => reply }) });
    const row = { agentId: 'KAG-A', status: 'active', runId: null, simulated: false };
    await expect(s.agents.update(row)).rejects.toMatchObject({ code: 'kya_row_missing' });
    reply.changes = 1;
    expect(await s.agents.update(row)).toEqual(row);
  });
  it('every store keeps runId and simulated through put, get and update', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    for (const [name, store] of Object.entries(s)) {
      const row = { [store.idField]: `id-${name}`, runId: 'R9', simulated: true };
      await store.put(row);
      expect(await store.get(`id-${name}`)).toEqual(row);
      await store.update(row);
      expect(await store.get(`id-${name}`)).toEqual(row);
    }
  });
  it('a written row always carries the run tags; a wrongly typed tag is refused', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    await s.requests.put({ requestId: 'KRQ-A', runId: undefined });
    expect(await s.requests.get('KRQ-A')).toEqual({ requestId: 'KRQ-A', runId: null, simulated: false });
    for (const bad of [{ simulated: 'true' }, { simulated: null }, { runId: 7 }, { runId: '' }, { runId: 'a b' }]) {
      await expect(s.agents.put({ agentId: 'KAG-A', ...bad })).rejects.toThrow(/kya_row_value_invalid/);
      await expect(s.agents.update({ agentId: 'KAG-A', runId: null, simulated: false, ...bad })).rejects.toThrow(/kya_row_value_invalid/);
    }
    expect(await s.agents.get('KAG-A')).toBeNull();
  });
  it('refuse a non-finite number at any depth instead of storing null', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    await expect(s.mandates.put({ mandateId: 'KMD-A', spentCents: NaN })).rejects.toThrow(/kya_row_value_invalid/);
    await expect(s.mandates.put({ mandateId: 'KMD-A', reservations: { 'KRS-A': { amountCents: Infinity } } })).rejects.toThrow(/kya_row_value_invalid/);
    expect(await s.mandates.get('KMD-A')).toBeNull();
  });
  it('a JWK member that is not a plain public value is refused, never stored', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    const ok = { kty: 'OKP', crv: 'Ed25519', x: 'X' };
    for (const publicJwk of ['-----BEGIN PRIVATE KEY-----', {}, { ...ok, x: { d: 'SECRET' } }, { ...ok, x: undefined }, { ...ok, x: '-----BEGIN PRIVATE KEY-----' }, { ...ok, kty: 'RSA' }, { ...ok, crv: ['Ed25519'] }]) {
      await expect(s.keys.put({ keyId: 'kid', publicJwk })).rejects.toThrow(/kya_row_value_invalid/);
    }
    expect(await s.keys.get('kid')).toBeNull();
    expect(whitelistRow('kya_keys', { keyId: 'kid', publicJwk: null })).toEqual({ keyId: 'kid', publicJwk: null });
  });
  it('refuse a missing row id, a non-string query value, a bad time bound or limit, and inherited table names', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    for (const row of [{ status: 'active' }, { agentId: '' }, { agentId: 5 }]) {
      await expect(s.agents.put(row)).rejects.toThrow(/kya_row_id_missing/);
      await expect(s.agents.update({ ...row, runId: null, simulated: false })).rejects.toThrow(/kya_row_id_missing/);
    }
    for (const v of [undefined, null, '', 5]) {
      expect(() => s.agents.listWhere('operatorId', v)).toThrow(/kya_query_invalid/);
      expect(() => s.agents.listByRun(v)).toThrow(/kya_query_invalid/);
    }
    for (const [since, limit] of [[undefined, 10], ['yesterday', 10], ['2026-12-21T12:00:00.000Z', NaN], ['2026-12-21T12:00:00.000Z', 0]]) {
      await expect(s.requests.listSince(since, limit)).rejects.toThrow(/kya_query_invalid/);
    }
    expect(() => whitelistRow('toString', {})).toThrow(/kya_table_unknown/);
    expect(() => new KyaStore({ getDb: () => db, table: 'toString' })).toThrow(/kya_table_unknown/);
    expect(db.calls).toEqual([]);
  });
  it('update takes the full row: without its own runId and simulated it is refused and nothing changes', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    const row = { agentId: 'KAG-A', status: 'active', runId: 'R1', simulated: true };
    await s.agents.put(row);
    const partials = [{}, { runId: 'R1' }, { simulated: true }, { runId: undefined, simulated: true }, { runId: 'R1', simulated: undefined }];
    for (const tags of partials) await expect(s.agents.update({ agentId: 'KAG-A', status: 'retired', ...tags })).rejects.toThrow(/kya_row_run_tags_missing/);
    await expect(s.agents.update(Object.assign(Object.create({ runId: null, simulated: false }), { agentId: 'KAG-A' }))).rejects.toThrow(/kya_row_run_tags_missing/);
    expect(await s.agents.get('KAG-A')).toEqual(row);
    await s.agents.update({ ...row, status: 'retired' });
    expect(await s.agents.get('KAG-A')).toEqual({ ...row, status: 'retired' });
  });
  it('a principal mask is stored only in its masked form', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    for (const principalMask of ['BYR-ABCDEFGHIJ', 'BYR-…ABCDEFGHIJ', 'BYR-ABCDEF…GHIJ', '…GHIJ', '', 7, { id: 'x' }]) {
      await expect(s.credentials.put({ credentialId: 'KPC-A', principalMask })).rejects.toThrow(/kya_row_value_invalid/);
      expect(() => whitelistRow('kya_mandates', { mandateId: 'KMD-A', principalMask })).toThrow(/kya_row_value_invalid/);
    }
    expect(await s.credentials.get('KPC-A')).toBeNull();
    expect(whitelistRow('kya_mandates', { principalMask: 'BYR-…GHIJ' })).toEqual({ principalMask: 'BYR-…GHIJ' });
    expect(whitelistRow('kya_mandates', { principalMask: null })).toEqual({ principalMask: null });
  });
  it('a read that does not settle is rejected with a code, its timer cleared and its late result swallowed; writes are never timed out', async () => {
    const db = fakeQueryDb();
    const unhandled = []; const seen = (e) => unhandled.push(e);
    process.on('unhandledRejection', seen);
    try {
      const late = () => new Promise((_, rej) => { setTimeout(() => rej(new Error('late')), 40); });
      const s = createKyaStores({ getDb: () => ({ ...db, getById: late, query: late }), readTimeoutMs: 10 });
      const reads = [() => s.agents.get('KAG-A'), () => s.agents.listByRun('R1'), () => s.agents.listWhere('operatorId', 'KOP-A'), () => s.requests.listSince('2026-12-21T12:00:00.000Z')];
      for (const read of reads) await expect(read()).rejects.toMatchObject({ code: 'kya_store_timeout' });
      // a caller that reads a whole run may allow more
      const slowDb = { ...db, query: () => new Promise((r) => { setTimeout(() => r([]), 30); }) };
      const slow = createKyaStores({ getDb: () => slowDb, readTimeoutMs: 10 });
      expect(await slow.agents.listByRun('R1', { timeoutMs: 1000 })).toEqual([]);
      expect(await slow.agents.listWhere('operatorId', 'KOP-A', { timeoutMs: 1000 })).toEqual([]);
      expect(await slow.requests.listSince('2026-12-21T12:00:00.000Z', 10, { timeoutMs: 1000 })).toEqual({ rows: [], truncated: false });
      const slowWrite = createKyaStores({ getDb: () => ({ ...db, insert: () => new Promise((r) => { setTimeout(r, 30); }) }), readTimeoutMs: 10 });
      expect(await slowWrite.agents.put({ agentId: 'KAG-A' })).toMatchObject({ agentId: 'KAG-A' });
      await new Promise(r => setTimeout(r, 60));
      expect(unhandled).toEqual([]);
    } finally { process.off('unhandledRejection', seen); }
  });
  it('refuses a read timeout that a timer cannot hold (it would fire at once), and leaves no timer after a normal read', async () => {
    const db = fakeQueryDb();
    for (const readTimeoutMs of [0, -1, NaN, Infinity, 2 ** 31, '3000', null]) expect(() => createKyaStores({ getDb: () => db, readTimeoutMs }), String(readTimeoutMs)).toThrow(/kya_timeout_invalid/);
    vi.useFakeTimers();
    try {
      const s = createKyaStores({ getDb: () => db });
      expect(await s.agents.get('KAG-A')).toBeNull();
      expect(await s.agents.listByRun('R1')).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      const stuck = createKyaStores({ getDb: () => ({ getById: () => new Promise(() => {}) }) }).agents.get('KAG-A');
      const settled = expect(stuck).rejects.toThrow(/kya_store_timeout/);
      await vi.advanceTimersByTimeAsync(2999);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await settled;
    } finally { vi.useRealTimers(); }
  });
});

describe('reads for the later assessment (plan K5)', () => {
  const at = (s) => `2026-12-25T12:00:${s}.000Z`;
  it('the verifications that wait since a time, newest first, cut at the limit; finished ones do not count towards it', async () => {
    const db = fakeQueryDb(); const { verifications } = createKyaStores({ getDb: () => db });
    for (const [id, s, pagesPending] of [['V1', '01', 1], ['V2', '02', 0], ['V3', '03', 1], ['V4', '04', 2]]) await verifications.put({ verificationId: id, ts: at(s), hijack: { degraded: true, pagesPending } });
    for (let i = 0; i < 20; i++) await verifications.put({ verificationId: `D${i}`, ts: at('05'), hijack: { degraded: true, pagesPending: 1 }, hijackLater: { reason: 'scored' } });
    await verifications.put({ verificationId: 'OLD', ts: at('06'), hijack: { degraded: true } });   // v2
    const ids = async (...a) => { const r = await verifications.listPendingSince(...a); return [r.rows.map(v => v.verificationId), r.truncated]; };
    expect(await ids(at('02'), 10)).toEqual([['V4', 'V3'], false]);
    expect(await ids(at('01'), 2)).toEqual([['V4', 'V3'], true]);
    for (const bad of [['yesterday', 5], [at('01'), 0]]) await expect(verifications.listPendingSince(...bad)).rejects.toMatchObject({ code: 'kya_query_invalid' });
  });
  it('Postgres itself leaves the finished ones out, before the limit', async () => {
    const raw = vi.fn(async () => ['04', '03', '02'].map(s => ({ data: { verificationId: s, ts: at(s), hijack: { pagesPending: 1 } } })));
    const { verifications } = createKyaStores({ getDb: () => ({ ...fakeQueryDb(), raw }) });
    expect(await verifications.listPendingSince(at('01'), 2)).toMatchObject({ rows: [{ verificationId: '04' }, { verificationId: '03' }], truncated: true });
    const [sql, params] = raw.mock.calls[0];
    expect(sql).toMatch(/'pagesPending' <> '0' AND data->>'hijackLater' IS NULL ORDER BY created_at DESC LIMIT \?$/);
    expect(params).toEqual([at('01'), 3]);
  });
  it('an agent\'s rows before a time: later ones do not use up the limit', async () => {
    const db = fakeQueryDb(); const { requests } = createKyaStores({ getDb: () => db });
    for (const s of ['01', '02', '03', '04']) await requests.put({ requestId: `R${s}`, ts: at(s), agentId: 'KAG-A' });
    const { rows, truncated } = await requests.listByAgentSince('KAG-A', at('01'), 2, { before: at('03') });
    expect([rows.map(r => r.requestId), truncated]).toEqual([['R02', 'R01'], false]);
    await expect(requests.listByAgentSince('KAG-A', at('01'), 2, { before: 'soon' })).rejects.toMatchObject({ code: 'kya_query_invalid' });
  });
});

describe('the read of a checkout', () => {
  it('the Postgres db has `raw`: without it every checkout would go back to four reads, and nothing would say so', () => {
    expect(typeof db_ops_pg.raw).toBe('function');
  });
  const IDS = { keyId: 'k', agentId: 'KAG-A', operatorId: 'KOP-A', mandateId: 'KMD-A' };
  const EMPTY = { key_row: null, agent_row: null, operator_row: null, mandate_row: null };
  const over = (raw, options = {}) => { const db = { ...fakeQueryDb(), raw }; const getDb = () => db; return createCheckoutRead({ getDb, stores: createKyaStores({ getDb }), ...options }); };
  it('gives parsed rows, null for a missing one, whether the db parsed the JSON or not', async () => {
    const row = { keyId: 'k', status: 'active' };
    for (const key_row of [row, JSON.stringify(row)]) expect(await over(async () => [{ ...EMPTY, key_row }])(IDS)).toEqual({ key: row, agent: null, operator: null, mandate: null });
  });
  it('an answer that is not one row with the four columns is an error, never "missing"', async () => {
    const { mandate_row: _m, ...three } = EMPTY;
    for (const reply of [undefined, null, [], [null], [three], [EMPTY, EMPTY], [{ data: {} }]]) await expect(over(async () => reply)(IDS), JSON.stringify(reply)).rejects.toMatchObject({ code: 'kya_query_invalid' });
  });
  it('an id the key row does not have finds nothing on either path', async () => {
    const seen = [];
    const ids = { ...IDS, agentId: undefined };
    expect((await over(async (_sql, params) => { seen.push(params); return [EMPTY]; })(ids)).agent).toBeNull();
    expect(seen).toEqual([['k', null, 'KOP-A', 'KMD-A']]);
    const db = fakeQueryDb(); const getDb = () => db;
    expect(await createCheckoutRead({ getDb, stores: createKyaStores({ getDb }) })(ids)).toEqual({ key: null, agent: null, operator: null, mandate: null });
    expect(db.calls.map(c => c.table)).toEqual(['kya_keys', 'kya_operators', 'kya_mandates']);
  });
  it('refuses a timeout that is not one', () => {
    expect(() => over(async () => [EMPTY], { readTimeoutMs: 0 })).toThrow(/kya_timeout_invalid/);
  });
});
