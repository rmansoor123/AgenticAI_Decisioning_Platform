// seller plan S1 Task 3: writing the assessment beside the present decision, best effort.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { recordHonestAssessment } from '../record.js';

const RUN = '2026-12-25T12:00:00.000Z';
const base = { sellerId: 'SLR-1', status: 'ACTIVE', onboardingRiskAssessment: { evaluatedAt: RUN } };
let row, db, warn;
beforeEach(() => {
  row = structuredClone(base);
  db = { getById: vi.fn(async () => (row ? { data: structuredClone(row) } : null)), update: vi.fn(async (_t, _k, _id, data) => { row = data; }) };
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
const record = (over = {}) => recordHonestAssessment({ db, sellerId: 'SLR-1', sellerData: { sellerId: 'SLR-1', email: 'ann@example.com' }, evidence: [], evaluatedAt: RUN, screenPerson: async () => null, findDuplicates: async () => [], now: () => 0, limitMs: 30, ...over });

describe('recordHonestAssessment', () => {
  it('adds one field and changes no other', async () => {
    await record();
    const { honestAssessment, ...rest } = row;
    expect(rest).toEqual(base);
    expect(honestAssessment).toMatchObject({ version: 'seller-honest-v1', action: 'REVIEW' });
  });
  it('keeps what was written while it worked', async () => {
    const SAFETY = { blocked: true, at: 'x' };
    await record({ findDuplicates: async () => { row = { ...row, status: 'SUSPENDED', safety: SAFETY, kycVerified: false, idVerification: { isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] } }; return []; } });
    expect(row).toMatchObject({ status: 'SUSPENDED', safety: SAFETY, idVerification: { isValid: false, flags: ['SAFETY_DOCUMENT_FAILED'] }, honestAssessment: { action: 'REVIEW' } });
  });
  it('does not write over a newer run, a run that has just begun, or a deleted seller', async () => {
    for (const now of [{ ...base, onboardingRiskAssessment: { evaluatedAt: '2026-12-25T12:00:01.000Z' } }, { sellerId: 'SLR-1', status: 'EVALUATING' }, null]) {
      row = now;
      await record();
      expect(db.update).not.toHaveBeenCalled();
    }
    row = { sellerId: 'SLR-1' };
    await record({ evaluatedAt: undefined });
    expect(db.update).not.toHaveBeenCalled();
  });
  it('never rejects and never logs a value', async () => {
    const boom = async () => { throw Object.assign(new Error('Key (email)=(ann@example.com)'), { code: '23505' }); };
    const hang = () => new Promise(() => {});
    for (const over of [{ db: { ...db, getById: boom } }, { db: { ...db, getById: hang } }, { db: { ...db, update: boom } }, { db: { ...db, update: hang } }, { db: null }, { now: () => { throw new Error('ann@example.com'); } }, { now: () => NaN }]) await expect(record(over)).resolves.toBeUndefined();
    await expect(recordHonestAssessment()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/ann@/);
  });
  it('starts after the caller has gone on', () => {
    void record();
    expect(db.getById).not.toHaveBeenCalled();
  });
});
