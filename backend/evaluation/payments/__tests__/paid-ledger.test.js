import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { FileUsdCap, readLedger, RUN_CAP_USD, P4_TOTAL_CAP_USD } from '../paid-ledger.js';

const file = () => path.join(mkdtempSync(path.join(tmpdir(), 'pay-ledger-')), 'paid-ledger.json');

describe('durable paid ledger (ruling 18)', () => {
  it('caps a run at $1.00 and P4 at $2.00, writes through on every record, and survives a restart', () => {
    expect([RUN_CAP_USD, P4_TOTAL_CAP_USD]).toEqual([1, 2]);
    const f = file();
    const a = new FileUsdCap({ file: f, runId: 'PBR-A' });
    expect(a.fits(0.9)).toBe(true);
    a.record(0.9);
    expect(readLedger(f).totalUsd).toBeCloseTo(0.9, 9);           // on disk before record() returned
    expect(a.fits(0.2)).toBe(false);                              // run cap
    a.finish('complete');
    const b = new FileUsdCap({ file: f, runId: 'PBR-B' });       // a later run (or a restart) sees the total
    expect(b.totalUsd).toBeCloseTo(0.9, 9);
    b.record(0.95);
    const c = new FileUsdCap({ file: f, runId: 'PBR-C' });
    expect(c.fits(0.2)).toBe(false);                              // P4 total: 1.85 + 0.2 > 2.00
    expect(c.fits(0.1)).toBe(true);
    const again = new FileUsdCap({ file: f, runId: 'PBR-B' });    // restarting the same run continues its spend
    expect(again.spentUsd).toBeCloseTo(0.95, 9);
    expect(again.fits(0.1)).toBe(false);
  });
  it('a settle below the reservation lowers the spend but never below zero; the file is never left half-written', () => {
    const f = file();
    const a = new FileUsdCap({ file: f, runId: 'PBR-S' });
    a.record(0.02); a.record(-0.015);
    expect(a.spentUsd).toBeCloseTo(0.005, 9);
    a.record(-1);
    expect(a.spentUsd).toBe(0);
    expect(() => JSON.parse(readFileSync(f, 'utf8'))).not.toThrow();
    expect(existsSync(`${f}.tmp`)).toBe(false);
  });
  it('refuses a run cap above $1.00 and a malformed run id', () => {
    expect(() => new FileUsdCap({ file: file(), runId: 'PBR-X', maxUsd: 1.5 })).toThrow(/run_cap_too_high/);
    expect(() => new FileUsdCap({ file: file(), runId: '../x' })).toThrow(/run_id_invalid/);
  });
  it('A10: two live instances re-read the ledger, so neither overwrites the other\'s total; positive control: each sees the other\'s spend', () => {
    const f = file();
    const a = new FileUsdCap({ file: f, runId: 'PBR-LIVE-A' });
    const b = new FileUsdCap({ file: f, runId: 'PBR-LIVE-B' });
    a.record(0.6);
    b.record(0.7);                                                // b must not write a stale total of 0.7
    expect(readLedger(f).totalUsd).toBeCloseTo(1.3, 9);
    expect(a.totalUsd).toBeCloseTo(1.3, 9);
    expect(a.fits(0.75)).toBe(false);                             // 1.3 + 0.75 > 2.00 (a's own spend 0.6 + 0.75 would fit its run cap)
    expect(a.fits(0.4)).toBe(true);
    a.finish('complete');
    expect(readLedger(f).runs['PBR-LIVE-B'].spentUsd).toBeCloseTo(0.7, 9);   // a's finish kept b's entry
  });
  it('an unreadable ledger fails closed: fits() refuses and record() throws ledger_invalid', () => {
    const f = file();
    const a = new FileUsdCap({ file: f, runId: 'PBR-BAD' });
    expect(a.fits(0.01)).toBe(true);                              // positive control
    writeFileSync(f, '{ not json');
    expect(a.fits(0.01)).toBe(false);
    expect(() => a.record(0.01)).toThrow(/ledger_invalid/);
    expect(() => new FileUsdCap({ file: f, runId: 'PBR-BAD2' })).toThrow(/ledger_invalid/);
  });
});
