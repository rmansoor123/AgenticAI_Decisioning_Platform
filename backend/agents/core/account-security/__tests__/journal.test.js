import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../safety/__tests__/helpers/fake-query-db.js';
import { ChangeJournal, JOURNAL_FIELDS } from '../journal.js';

const entry = (over = {}) => ({ entryId: 'JRN-E1', acct: 'A1', field: 'email', before: 'a@example.test', after: 'b@example.test', sessionId: 'S1', actor: 'owner', sourceEventId: 'E1', compensates: null, ts: '2026-12-10T10:00:00.000Z', runId: 'R1', simulated: true, ...over });
const minute = (i) => `2026-12-10T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`;

describe('ChangeJournal (append-only, R7)', () => {
  it('exposes only append, list, latest and count (no update/delete code path)', () => {
    expect(Object.getOwnPropertyNames(ChangeJournal.prototype).sort()).toEqual(['append', 'constructor', 'count', 'earliest', 'latest', 'list', 'listAll']);
    const src = readFileSync(new URL('../journal.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/\.(update|delete|upsert|run|raw)\(/);
    expect(JOURNAL_FIELDS).toEqual(['email', 'phone', 'mfa', 'bank']);
  });
  it('appends once and refuses a second entry with the same id', async () => {
    const db = fakeQueryDb({ appendOnly: ['account_change_journal'] });
    const j = new ChangeJournal({ getDb: () => db, accountField: 'acct' });
    await j.append(entry());
    await expect(j.append(entry({ after: 'c@example.test' }))).rejects.toMatchObject({ code: 'journal_entry_exists' });
    expect(db.tables.get('account_change_journal').get('JRN-E1').data.after).toBe('b@example.test');
  });
  it('validates field, actor, timestamp and bank value shape', async () => {
    const j = new ChangeJournal({ getDb: () => fakeQueryDb(), accountField: 'acct', actors: ['seller', 'analyst', 'system'] });
    await expect(j.append(entry({ field: 'address' }))).rejects.toMatchObject({ code: 'invalid_journal_entry' });
    await expect(j.append(entry({ actor: 'owner' }))).rejects.toMatchObject({ code: 'invalid_journal_entry' });
    await expect(j.append(entry({ actor: 'seller', ts: 'yesterday' }))).rejects.toMatchObject({ code: 'invalid_journal_entry' });
    await expect(j.append(entry({ actor: 'seller', field: 'bank', before: null, after: { token: 'btok_1', last4: '12a4' } }))).rejects.toMatchObject({ code: 'invalid_journal_entry' });
    await expect(j.append(entry({ actor: 'seller', field: 'bank', before: null, after: { token: 'btok_123456789', last4: '1234' } }))).resolves.toMatchObject({ field: 'bank' });
  });
  it('maps a database append-only rejection (P0001) or unique conflict to journal_entry_exists', async () => {
    for (const code of ['P0001', '23505']) {
      const db = { getById: async () => null, insert: async () => { throw Object.assign(new Error('append-only'), { code }); } };
      const j = new ChangeJournal({ getDb: () => db, accountField: 'acct' });
      await expect(j.append(entry())).rejects.toMatchObject({ code: 'journal_entry_exists' });
    }
    const boom = new ChangeJournal({ getDb: () => ({ getById: async () => null, insert: async () => { throw Object.assign(new Error('down'), { code: 'ECONNRESET' }); } }), accountField: 'acct' });
    await expect(boom.append(entry())).rejects.toMatchObject({ code: 'ECONNRESET' });
  });
  it('lists, finds the latest per field and counts a window', async () => {
    const db = fakeQueryDb();
    const j = new ChangeJournal({ getDb: () => db, accountField: 'acct' });
    await j.append(entry({ entryId: 'J1', ts: '2026-12-10T08:00:00.000Z' }));
    await j.append(entry({ entryId: 'J2', field: 'phone', before: '1', after: '+1-555-0100', ts: '2026-12-10T09:00:00.000Z' }));
    await j.append(entry({ entryId: 'J3', ts: '2026-12-10T10:00:00.000Z' }));
    expect((await j.list('A1')).map(e => e.entryId)).toEqual(['J1', 'J2', 'J3']);
    expect((await j.latest('A1', 'email', '2026-12-10T09:30:00.000Z')).entryId).toBe('J1');
    expect(await j.latest('A1', 'bank', '2026-12-11T00:00:00.000Z')).toBeNull();
    expect(await j.count('A1', '2026-12-10T08:30:00.000Z', '2026-12-10T10:00:00.000Z')).toBe(1);   // J2 only (until exclusive)
  });
  it('F7: list with a limit returns the LAST entries in ascending order', async () => {
    const db = fakeQueryDb();
    const j = new ChangeJournal({ getDb: () => db, accountField: 'acct' });
    for (let i = 0; i < 10; i++) await j.append(entry({ entryId: `J${i}`, ts: minute(i) }));
    expect((await j.list('A1', { limit: 3 })).map(e => e.entryId)).toEqual(['J7', 'J8', 'J9']);
  });
  it('F7: latest() is correct past 500 entries (the newest per field before the bound)', async () => {
    const db = fakeQueryDb();
    const j = new ChangeJournal({ getDb: () => db, accountField: 'acct' });
    for (let i = 0; i < 600; i++) await j.append(entry({ entryId: `J${i}`, ts: minute(i), field: i % 2 ? 'phone' : 'email' }));
    expect((await j.latest('A1', 'email', minute(550))).entryId).toBe('J548');
    expect((await j.latest('A1', 'phone', minute(599))).entryId).toBe('J597');
    expect((await j.latest('A1', 'email', minute(1))).entryId).toBe('J0');
    expect((await j.latest('A1', 'email', minute(0)))).toBeNull();
    expect(await j.count('A1', minute(0), minute(600))).toBe(600);
  });
  it('earliest: the first entry of one field in the range, even when thousands of later entries of other fields exist', async () => {
    const db = fakeQueryDb({ appendOnly: ['account_change_journal'] });
    const j = new ChangeJournal({ getDb: () => db, accountField: 'acct', actors: ['seller', 'analyst', 'system'] });
    await j.append(entry({ entryId: 'JE-2', actor: 'seller', ts: '2026-12-10T10:05:00.000Z' }));
    await j.append(entry({ entryId: 'JE-1', actor: 'seller', ts: '2026-12-10T10:01:00.000Z', before: 'first@example.test' }));
    for (let i = 0; i < 2100; i++) await j.append(entry({ entryId: `JP-${i}`, actor: 'seller', field: 'phone', before: null, after: '+1-555-0100', ts: `2026-12-10T11:00:00.${String(i % 1000).padStart(3, '0')}Z` }));
    expect((await j.earliest('A1', 'email', '2026-12-10T10:00:00.000Z', '2026-12-10T12:00:00.000Z')).entryId).toBe('JE-1');
    expect(await j.earliest('A1', 'email', '2026-12-10T10:02:00.000Z', '2026-12-10T10:05:00.000Z')).toBeNull();
    await expect(j.earliest('A1', 'nope', '2026-12-10T10:00:00.000Z', '2026-12-10T12:00:00.000Z')).rejects.toMatchObject({ code: 'invalid_journal_entry' });
  });
});
