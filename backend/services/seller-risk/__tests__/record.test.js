// seller plan S1 Task 3: writing the assessment beside the present decision, best effort, in one conditional statement.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { recordHonestAssessment } from '../record.js';

const RUN = '2026-12-25T12:00:00.000Z';
let db, warn;
beforeEach(() => {
  db = { run: vi.fn(async () => ({ changes: 1 })), getById: vi.fn(), update: vi.fn(), raw: vi.fn() };
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  warn.mockClear();
});
const record = (over = {}) => recordHonestAssessment({ db, sellerId: 'SLR-1', sellerData: { sellerId: 'SLR-1', email: 'ann@example.com' }, evidence: [], evaluatedAt: RUN, screenPerson: async () => null, findDuplicates: async () => [], now: () => 0, isPostgres: () => true, limitMs: 30, ...over });

describe('recordHonestAssessment', () => {
  it('sets one field in one statement, only for the decision of this run', async () => {
    await record();
    expect(db.run).toHaveBeenCalledTimes(1);
    const [sql, params] = db.run.mock.calls[0];
    // the whole statement: it names no other field and not updated_at, so status, safety and document failures stay as they are
    expect(sql.replace(/\s+/g, ' ')).toBe("UPDATE sellers SET data = jsonb_set(data, '{honestAssessment}', ?::jsonb, true) WHERE seller_id = ? AND data->'onboardingRiskAssessment'->>'evaluatedAt' = ?");
    expect(JSON.parse(params[0])).toMatchObject({ version: 'seller-honest-v1', action: 'REVIEW' });
    expect(params.slice(1)).toEqual(['SLR-1', RUN]);
    // nothing is read before it and no whole row is written
    for (const f of ['getById', 'update', 'raw']) expect(db[f]).not.toHaveBeenCalled();
  });
  it('without the time of a run it writes nothing', async () => {
    for (const evaluatedAt of [undefined, null, '']) await record({ evaluatedAt });
    expect(db.run).not.toHaveBeenCalled();
  });
  it('records nothing on another database, and says so in one line', async () => {
    const findDuplicates = vi.fn();
    await record({ isPostgres: () => false, findDuplicates });
    await record({ isPostgres: undefined, findDuplicates }); // no database was set up in this test
    expect(db.run).not.toHaveBeenCalled();
    expect(findDuplicates).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual(Array(2).fill(['[HonestAssessment] not recorded: the database is not Postgres']));
  });
  it('never rejects and never logs a value', async () => {
    const boom = async () => { throw Object.assign(new Error('Key (email)=(ann@example.com)'), { code: '23505' }); };
    const hang = () => new Promise(() => {});
    for (const over of [{ db: { run: boom } }, { db: { run: hang } }, { db: null }, { now: () => { throw new Error('ann@example.com'); } }, { now: () => NaN }]) await expect(record(over)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(5);
    await expect(recordHonestAssessment()).resolves.toBeUndefined();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/ann@/);
  });
  it('starts after the caller has gone on', () => {
    const isPostgres = vi.fn(() => true);
    void record({ isPostgres });
    expect(isPostgres).not.toHaveBeenCalled();
  });
});
