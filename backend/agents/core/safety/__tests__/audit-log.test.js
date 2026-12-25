import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'crypto';
import { canonicalJson, sha256Hex } from '../governance/canonical-json.js';
import {
  AuditLog, AUDIT_TABLE, GENESIS_HASH, AUDIT_EVENT_TYPES, sanitizeAuditEvent, buildEntry, entryBodyOf, hashBody,
  verifyChain, isUniqueViolation, createAuditLog
} from '../governance/audit-log.js';
import { notifyAudit } from '../governance/notify.js';
import { fakeQueryDb } from './helpers/fake-query-db.js';

const auditDb = (opts = {}) => fakeQueryDb({ unique: { [AUDIT_TABLE]: ['seq', 'prevHash'] }, appendOnly: [AUDIT_TABLE], ...opts });
const EVENT = { type: 'control.kill_switch', actor: 'alice', subject: { kind: 'control', id: 'kill_switch' }, summary: { on: true, reason: 'storm' } };

describe('canonical JSON (plan e ruling 3)', () => {
  it('sorts keys by UTF-16 code units, drops undefined members, keeps array order, no whitespace', () => {
    expect(canonicalJson({ b: 1, a: [3, 1, { d: null, c: 'x' }], z: undefined, B: true })).toBe('{"B":true,"a":[3,1,{"c":"x","d":null}],"b":1}');
    expect(canonicalJson('é"\n')).toBe('"é\\"\\n"');
    expect(canonicalJson([undefined])).toBe('[null]');
    expect(() => canonicalJson({ x: NaN })).toThrow(/non-finite/);
    expect(() => canonicalJson({ x: () => 1 })).toThrow(/unsupported/);
  });

  it('sha256Hex hashes the UTF-8 bytes', () => {
    expect(sha256Hex('é')).toBe(createHash('sha256').update(Buffer.from('é', 'utf8')).digest('hex'));
  });
});

describe('sanitizeAuditEvent (ruling 7)', () => {
  it('keeps ids and scalar summaries, drops secret-like keys, redacts PII and caps strings', () => {
    const e = sanitizeAuditEvent({
      type: 'policy.updated', actor: 'bob', subject: { kind: 'policy', id: 'TS-X' },
      summary: { reason: `call me at alice@example.com ${'x'.repeat(400)}`, adminToken: 'secret-value', apiKey: 'k', nested: { a: 1 }, changedFields: ['layers', 'thresholds'], fromVersion: 2 },
      refs: ['LBL-1', 'not an id!', 'APL-2']
    });
    expect(e.summary).not.toHaveProperty('adminToken');
    expect(e.summary).not.toHaveProperty('apiKey');
    expect(e.summary).not.toHaveProperty('nested');
    expect(e.summary.reason).not.toContain('alice@example.com');
    expect(e.summary.reason.length).toBeLessThanOrEqual(200);
    expect(e.summary.changedFields).toEqual(['layers', 'thresholds']);
    expect(e.refs).toEqual(['LBL-1', 'APL-2']);
    expect(() => sanitizeAuditEvent({ type: 'made.up' })).toThrow(/unknown audit event type/);
    expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['policy.promoted', 'control.kill_switch', 'control.quarantine', 'containment.mode_changed', 'containment.tool_approved', 'appeal.decided']));
  });
});

describe('entries and chain verification (ruling 3)', () => {
  it('hashes exactly the documented body; the first entry links to the genesis hash', () => {
    const e = buildEntry({ seq: 1, prevHash: GENESIS_HASH, at: '2026-12-12T10:00:00.000Z', entryId: 'AUD-000000000001-abcd', event: sanitizeAuditEvent(EVENT) });
    expect(Object.keys(entryBodyOf(e)).sort()).toEqual(['actor', 'at', 'entryId', 'prevHash', 'refs', 'seq', 'subject', 'summary', 'type', 'v']);
    expect(e.entryHash).toBe(sha256Hex(canonicalJson(entryBodyOf(e))));
    expect(e.entryHash).toBe(hashBody(entryBodyOf(e)));
    expect(e.prevHash).toBe('0'.repeat(64));
  });

  it('reports the first broken link: tampered summary, broken prev link, missing seq, malformed timestamp', () => {
    const chain = [];
    let prev = GENESIS_HASH;
    for (let seq = 1; seq <= 4; seq++) {
      const e = buildEntry({ seq, prevHash: prev, at: `2026-12-12T10:00:0${seq}.000Z`, entryId: `AUD-${String(seq).padStart(12, '0')}-0000`, event: sanitizeAuditEvent(EVENT) });
      chain.push(e); prev = e.entryHash;
    }
    expect(verifyChain(chain)).toMatchObject({ ok: true, count: 4, headSeq: 4, headHash: chain[3].entryHash, firstBreak: null });
    expect(verifyChain([])).toMatchObject({ ok: true, count: 0, headHash: GENESIS_HASH });
    const tampered = structuredClone(chain); tampered[2].summary.on = false;
    expect(verifyChain(tampered).firstBreak).toEqual({ seq: 3, reason: 'hash_mismatch' });
    const relinked = structuredClone(chain); relinked[1].prevHash = 'f'.repeat(64);
    expect(verifyChain(relinked).firstBreak).toEqual({ seq: 2, reason: 'prev_hash_mismatch' });
    expect(verifyChain([chain[0], chain[2], chain[3]]).firstBreak).toEqual({ seq: 2, reason: 'missing' });
    const bad = structuredClone(chain); bad[0].at = '2026-12-12 10:00';
    expect(verifyChain(bad).firstBreak).toEqual({ seq: 1, reason: 'malformed' });
    expect(verifyChain(chain, { expectedCount: 5 }).firstBreak).toEqual({ seq: 5, reason: 'row_count_mismatch' });
  });
});

describe('AuditLog', () => {
  it('appends a contiguous chain, newest-first listing, and verifies it from the store', async () => {
    const db = auditDb();
    let ms = 0;
    const log = new AuditLog({ getDb: () => db, clock: () => Date.parse('2026-12-12T10:00:00.000Z') + (ms += 1000) });
    for (let i = 0; i < 3; i++) await log.append({ ...EVENT, summary: { on: i % 2 === 0, reason: `r${i}` } });
    const listed = await log.list({ limit: 10 });
    expect(listed.map(e => e.seq)).toEqual([3, 2, 1]);
    expect(listed[2].prevHash).toBe(GENESIS_HASH);
    expect(listed[1].prevHash).toBe(listed[2].entryHash);
    expect(await log.verify()).toMatchObject({ ok: true, count: 3, headSeq: 3, firstBreak: null });
    expect((await log.list({ limit: 1, beforeSeq: 3 })).map(e => e.seq)).toEqual([2]);
    expect(log.status()).toMatchObject({ enabled: true, appended: 3, failed: 0 });
  });

  it('serialises concurrent appends from TWO instances (two processes) on the unique indexes: no fork, no gap', async () => {
    const db = auditDb({ slow: true });
    const sleep = vi.fn(async () => {});
    const a = new AuditLog({ getDb: () => db, sleep, maxAttempts: 50 });
    const b = new AuditLog({ getDb: () => db, sleep, maxAttempts: 50 });
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).append({ ...EVENT, summary: { on: true, reason: `c${i}` } })));
    const res = await a.verify();
    expect(res).toMatchObject({ ok: true, count: 20, headSeq: 20 });
    expect(a.status().retries + b.status().retries).toBeGreaterThan(0);   // the race really happened and was resolved by retry
  });

  it('never overwrites: the append-only store rejects a pk collision instead of upserting', async () => {
    const db = auditDb();
    const log = new AuditLog({ getDb: () => db, idFn: () => 'AUD-FIXED' });
    await log.append(EVENT);
    await expect(log.append(EVENT)).rejects.toThrow(/append-only/);
    expect(db.tables.get(AUDIT_TABLE).size).toBe(1);
  });

  it('record() never rejects: a failing store is counted, published (no content) and warned once', async () => {
    const publish = vi.fn();
    const warn = vi.fn();
    const db = { count: async () => 0, query: async () => [], insert: async () => { throw Object.assign(new Error('boom'), { code: 'ECONNREFUSED' }); } };
    const log = new AuditLog({ getDb: () => db, eventBus: { publish }, log: warn });
    await expect(log.record(EVENT)).resolves.toBe(null);
    expect(log.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNREFUSED' });
    await expect(log.record({ type: 'nope' })).resolves.toBe(null);   // unknown type: counted too
    expect(log.status().failed).toBe(2);
    expect(publish).toHaveBeenCalledWith('safety:audit:write_failed', { type: 'control.kill_switch', at: expect.any(String) });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('boom');
    expect(warn).toHaveBeenCalledTimes(1);   // throttled to one line per minute
  });

  it('a damaged chain (no row at or after count) makes appends fail visibly instead of guessing a head', async () => {
    const db = auditDb();
    db.tables.set(AUDIT_TABLE, new Map([['AUD-X', { data: { seq: 1 } }], ['AUD-Y', { data: { seq: 1, prevHash: 'x' } }]]));
    const log = new AuditLog({ getDb: () => db });
    await expect(log.append(EVENT)).rejects.toThrow(/audit chain damaged/);
  });

  it('isUniqueViolation and createAuditLog (missing table -> null with one warning)', async () => {
    expect(isUniqueViolation({ code: '23505' })).toBe(true);
    expect(isUniqueViolation(new Error('UNIQUE constraint failed: index uq_safety_audit_log_seq'))).toBe(true);
    expect(isUniqueViolation(new Error('timeout'))).toBe(false);
    const warn = vi.fn();
    expect(await createAuditLog({ getDb: () => ({ count: async () => { throw Object.assign(new Error('relation "safety_audit_log" does not exist'), { code: '42P01' }); } }), log: warn })).toBe(null);
    expect(warn.mock.calls[0][0]).toMatch(/apply migration 021/);
    expect(await createAuditLog({ getDb: () => auditDb() })).toBeInstanceOf(AuditLog);
  });
});

describe('notifyAudit (ruling 5)', () => {
  it('never throws and never awaits, whatever the audit object does', () => {
    expect(() => notifyAudit(null, EVENT)).not.toThrow();
    expect(() => notifyAudit({ record: () => { throw new Error('sync'); } }, EVENT)).not.toThrow();
    expect(notifyAudit({ record: () => Promise.reject(new Error('async')) }, EVENT)).toBeUndefined();
    const record = vi.fn(() => new Promise(() => {}));   // never settles: the caller must not wait
    expect(notifyAudit({ record }, EVENT)).toBeUndefined();
    expect(record).toHaveBeenCalledWith(EVENT);
  });
});

describe('rulings L2 and F8', () => {
  it('L2: newEntryId carries 64 bits of randomness; a pk collision (append-only trigger) retries with a NEW entry_id, never as success', async () => {
    const { newEntryId } = await import('../governance/audit-log.js');
    expect(newEntryId(7)).toMatch(/^AUD-000000000007-[0-9a-f]{16}$/);
    expect(isUniqueViolation(new Error('safety_audit_log is append-only (UPDATE rejected)'))).toBe(true);
    expect(isUniqueViolation(new Error('safety_audit_log is append-only (DELETE rejected)'))).toBe(false);
    const db = auditDb();
    const ids = ['AUD-DUP', 'AUD-DUP', 'AUD-NEW'];
    // first append takes AUD-DUP; the second collides on the pk once (trigger), then succeeds with a fresh id
    const log = new AuditLog({ getDb: () => db, idFn: () => ids.shift(), sleep: async () => {} });
    await log.append(EVENT);
    const e2 = await log.append(EVENT);
    expect(e2.entryId).toBe('AUD-NEW');
    expect(e2.seq).toBe(2);
    expect(log.status().retries).toBe(1);
    expect(db.tables.get(AUDIT_TABLE).size).toBe(2);
    expect(await log.verify()).toMatchObject({ ok: true, count: 2 });
  });

  it('F8: verify() re-counts after reading and retries once, so a concurrent append is not a false row_count_mismatch', async () => {
    const db = auditDb();
    const log = new AuditLog({ getDb: () => db });
    for (let i = 0; i < 3; i++) await log.append(EVENT);
    const realCount = db.count;
    let calls = 0;
    db.count = async (n) => {
      const c = await realCount(n);
      calls++;
      if (calls === 1) {   // the 4th row lands right after the first count()
        const prev = [...db.tables.get(AUDIT_TABLE).values()].map(r => r.data).sort((a, b) => b.seq - a.seq)[0];
        const e = buildEntry({ seq: 4, prevHash: prev.entryHash, at: '2026-12-12T10:00:09.000Z', entryId: 'AUD-000000000004-aaaaaaaaaaaaaaaa', event: sanitizeAuditEvent(EVENT) });
        db.tables.get(AUDIT_TABLE).set(e.entryId, { data: e });
      }
      return c;
    };
    expect(await log.verify()).toMatchObject({ ok: true, count: 4, firstBreak: null });
  });
});

describe('fix round 1: surrogates, refs, secret keys', () => {
  const san = (summary, refs) => sanitizeAuditEvent({ ...EVENT, summary, refs });
  it('never emits a lone surrogate: emoji at the cap is kept whole or dropped, existing lone surrogates are replaced', () => {
    const r = san({ reason: 'x'.repeat(199) + '😀tail' }).summary.reason;
    expect(Array.from(r).length).toBeLessThanOrEqual(200);
    expect(r).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    const lone = san({ reason: 'a\ud83db\udc00c' }).summary.reason;
    expect(lone).toBe('a�b�c');
    expect(() => JSON.parse(JSON.stringify(lone))).not.toThrow();
    const a = sanitizeAuditEvent({ ...EVENT, actor: 'y'.repeat(63) + '😀' }).actor;
    expect(a).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
  it('drops PII and secret-like refs, counts them, keeps normal ids', () => {
    const e = san({}, ['alice@example.com', '555-123-4567', 'sk-proj-ABCDEF123', 'POL-TS-1', 'SV-0001', 'AGENT_ID', 'a b']);
    expect(e.refs).toEqual(['POL-TS-1', 'SV-0001', 'AGENT_ID']);
    expect(e.summary.droppedRefs).toBe(4);
    expect(JSON.stringify(e)).not.toMatch(/example\.com|555|sk-proj/);
    expect(san({}, ['LBL-1']).summary).not.toHaveProperty('droppedRefs');
  });
  it('drops secret-like keys (any case) and keeps the legitimate hook fields', () => {
    const bad = ['privateKey', 'signingKey', 'accessKey', 'credentials', 'bearer', 'sessionId', 'SESSION', 'Authorization', 'auth', 'passwd', 'password', 'apiKey', 'api_key', 'secret', 'clientSecret', 'cookie', 'authToken', 'policyKey', 'ssh_Key'];
    const good = { policyId: 'TS-X', mode: 'enforce', previousMode: 'shadow', actor: 'a', reason: 'r', agentId: 'ag', toolName: 't', version: 3, status: 'ok', count: 2 };
    const s = san({ ...Object.fromEntries(bad.map(k => [k, 'v'])), ...good }).summary;
    for (const k of bad) expect(s).not.toHaveProperty(k);
    expect(s).toEqual(good);
  });
});

describe('sanitizeAuditEvent final-review fixes', () => {
  const san = (summary, extra = {}) => sanitizeAuditEvent({ type: 'control.kill_switch', actor: 'a', summary, ...extra });

  it('strips control characters BEFORE redaction so an obfuscated email cannot survive', () => {
    const e = san({ reason: 'mail bob@exa\u0000mple.com now' });
    expect(e.summary.reason).not.toMatch(/bob@/);
    expect(e.summary.reason).not.toMatch(/[\u0000-\u001f]/);
  });

  it('bounds the input before redaction (a huge string never reaches redactPII whole) and still caps at max', () => {
    const big = 'a'.repeat(5_000_000);
    const t0 = Date.now();
    const e = san({ reason: big }, { actor: big });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(e.summary.reason.length).toBe(200);
    expect(Array.from(e.actor).length).toBe(64);
    const emoji = san({ reason: '😀'.repeat(300000) });
    expect(Array.from(emoji.summary.reason).length).toBe(200);
    expect(emoji.summary.reason).not.toMatch(/�/);
  });

  it('replaces summary string values (and array members) that carry secret-shaped tokens with [secret]', () => {
    const e = san({
      reason: 'rotated sk-abcdefghijklmnop today', k: 'ghp_abcdefghijklmnopqrstuvwxyz', aws: 'AKIAABCDEFGHIJKL',
      jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig', list: ['fine', 'xoxb-123-abc'], ok: 'plain reason with sk word', n: 3
    });
    expect(e.summary).toMatchObject({ reason: '[secret]', k: '[secret]', aws: '[secret]', jwt: '[secret]', list: ['fine', '[secret]'], ok: 'plain reason with sk word', n: 3 });
  });

  it('a control character cannot hide a secret-shaped value from the screen', () => {
    const e = san({ a: '\u0000sk-abcdefghijklmnop', b: 'ghp\u0000_abcdefghijklmnopqrstuvwxyz', c: 'note \u0007AKIAABCDEFGHIJKL' });
    expect(e.summary).toMatchObject({ a: '[secret]', b: '[secret]', c: '[secret]' });
  });
});

describe('ATO-3 recovery audit types', () => {
  it('accepts the ATO-3 recovery audit types (additive)', () => {
    expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['account_security.recovery_step', 'account_security.funds_lost']));
    expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['kya.operator_approval_recorded', 'kya.operator_activated', 'kya.operator_restricted', 'kya.operator_suspended', 'kya.operator_reinstated', 'kya.key_revoked']));
    expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['kya.action_flagged', 'kya.review_queued', 'kya.action_executed', 'kya.would_have_rollup']));
    expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['kya.liability_approval_recorded', 'kya.liability_confirmed', 'kya.liability_reopened', 'kya.liability_recovered', 'kya.recovery_reversed', 'kya.reserve_deposited']));
    expect(sanitizeAuditEvent({ type: 'account_security.recovery_step', actor: 'alice', subject: { kind: 'account', id: 'SLR-1' }, summary: { action: 'freeze', revokedCount: 2, sessionCount: 2 }, refs: ['CASE-ATO-0123456789AB'] }).summary).toEqual({ action: 'freeze', revokedCount: 2 });
  });
});
