import { describe, it, expect, vi } from 'vitest';
import { recordLabReport, listLabReports, latestLabReport, newReportId, LAB_REPORT_KINDS } from '../lab-reports.js';

function stubDb() {
  const rows = new Map();
  const ops = {
    insert: vi.fn(async (t, pk, id, data) => { expect([t, pk]).toEqual(['safety_lab_reports', 'report_id']); rows.set(id, structuredClone(data)); }),
    query: vi.fn(async (t, where, params, limit) => [...rows.values()].filter(d => d.kind === params[0]).slice(0, limit).map(data => ({ data }))),
    getAll: vi.fn(async (t, limit) => [...rows.values()].slice(0, limit).map(data => ({ data })))
  };
  return { getDb: () => ops, ops };
}

describe('lab reports', () => {
  it('records through db_ops and lists newest first, by kind', async () => {
    const { getDb, ops } = stubDb();
    expect(LAB_REPORT_KINDS).toEqual(['whitebox_gap', 'circuit_breaker', 'semantic_entropy_calibration']);
    expect(newReportId(new Date('2026-12-09T10:11:12Z'))).toMatch(/^SLR-202612091011-[0-9a-f]{4}$/);
    const a = await recordLabReport(getDb, { kind: 'whitebox_gap', actor: 'ctl', summary: { x: 1 }, now: new Date('2026-12-09T10:00:00Z') });
    const b = await recordLabReport(getDb, { kind: 'whitebox_gap', actor: 'ctl', summary: { x: 2 }, now: new Date('2026-12-09T11:00:00Z') });
    await recordLabReport(getDb, { kind: 'circuit_breaker', actor: 'ctl', now: new Date('2026-12-09T12:00:00Z') });
    expect((await listLabReports(getDb, { kind: 'whitebox_gap' })).map(r => r.reportId)).toEqual([b.reportId, a.reportId]);
    expect((await latestLabReport(getDb, 'whitebox_gap')).summary).toEqual({ x: 2 });
    expect(await listLabReports(getDb)).toHaveLength(3);
    expect(ops.query).toHaveBeenCalledWith('safety_lab_reports', "data->>'kind' = ?", ['whitebox_gap'], 200);
  });

  it('refuses unknown kinds and a missing actor', async () => {
    const { getDb } = stubDb();
    await expect(recordLabReport(getDb, { kind: 'misc', actor: 'a' })).rejects.toThrow(/kind/);
    await expect(recordLabReport(getDb, { kind: 'whitebox_gap' })).rejects.toThrow(/actor/);
  });
});
