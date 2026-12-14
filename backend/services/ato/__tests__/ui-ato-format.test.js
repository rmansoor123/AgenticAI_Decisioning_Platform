import { describe, it, expect } from 'vitest';
import { fmtTime, factorsText, histogramBinBand, RECOVERY_CHECKLIST, checklistRows, secondReviewerNeeded, recoveryErrorText, maskToken, fmtChangeValue, canCloseFalsePositive, toggleFieldSelection } from '../../../../src/components/ato/atoFormat.js';

describe('ATO UI helpers (Task 12)', () => {
  it('formats ISO timestamps and rejects junk', () => {
    expect(fmtTime('2026-12-12T10:05:09.123Z')).toBe('2026-12-12 10:05:09');
    expect(fmtTime('not a date')).toBe('—');
    expect(fmtTime(null)).toBe('—');
  });
  it('summarises the top four factors', () => {
    const f = [{ feature: 'session_mismatch', points: 25 }, { feature: 'device_new', points: 20 }, { feature: 'action_sensitivity', points: 10 }, { feature: 'ip_abuse', points: 5 }, { feature: 'network_risk', points: 1.5 }];
    expect(factorsText(f)).toBe('session mismatch +25, device new +20, action sensitivity +10, ip abuse +5');
    expect(factorsText([])).toBe('—');
    expect(factorsText(undefined)).toBe('—');
  });
  it('colours a histogram bin by the band bounds the API reports (m1), not fixed numbers', () => {
    const live = { greyFrom: 31, highFrom: 80 };
    const bin = (from) => ({ from, to: from === 90 ? 100 : from + 9 });
    expect([0, 10, 20, 30, 40, 50, 60, 70, 80, 90].map(f => histogramBinBand(bin(f), live)))
      .toEqual(['low', 'low', 'low', 'grey', 'grey', 'grey', 'grey', 'grey', 'high', 'high']);
    // the fallback bands: a straddling bin takes the band most of its scores fall in
    expect([20, 30, 60, 70].map(f => histogramBinBand(bin(f), { greyFrom: 31, highFrom: 66 }))).toEqual(['low', 'grey', 'grey', 'high']);
    expect(histogramBinBand(bin(70), null)).toBeNull();
    expect(histogramBinBand(bin(70), { greyFrom: 'x', highFrom: 80 })).toBeNull();
  });
});

import { actionRows, funnelRows, allShadow, POLICY_LABELS } from '../../../../src/components/ato/atoFormat.js';

describe('ATO-2 UI helpers (Task 12)', () => {
  const prevention = { actions: { byPolicy: { 'TS-ATO-STEP-UP': { would_have: 5, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 5 } }, 'TS-ATO-LOCK': { would_have: 1, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 1 } } } }, modes: { 'TS-ATO-STEP-UP': 'shadow', 'TS-ATO-REVOKE-SESSION': 'shadow', 'TS-ATO-PAYOUT-HOLD': 'shadow', 'TS-ATO-LOCK': 'shadow' } };
  it('one row per ATO policy in pack order, zeros where nothing was recorded, mode from the registry', () => {
    expect(actionRows(prevention).map(r => [r.policyId, r.mode, r.would_have, r.applied])).toEqual([['TS-ATO-STEP-UP', 'shadow', 5, 0], ['TS-ATO-REVOKE-SESSION', 'shadow', 0, 0], ['TS-ATO-PAYOUT-HOLD', 'shadow', 0, 0], ['TS-ATO-LOCK', 'shadow', 1, 0]]);
    expect(actionRows(null)).toEqual([]);
    expect(Object.keys(POLICY_LABELS)).toEqual(['TS-ATO-STEP-UP', 'TS-ATO-REVOKE-SESSION', 'TS-ATO-PAYOUT-HOLD', 'TS-ATO-LOCK', 'TS-ATO-MODEL']);
  });
  it('allShadow is true only when every known mode is shadow', () => {
    expect(allShadow(prevention)).toBe(true);
    expect(allShadow({ ...prevention, modes: { ...prevention.modes, 'TS-ATO-STEP-UP': 'block' } })).toBe(false);
    expect(allShadow({ modes: {} })).toBe(false);
  });
  it('funnel rows in stage order with a percentage of the first stage', () => {
    expect(funnelRows({ ACCESS: 4, PERSISTENCE: 2, CASHOUT_SETUP: 2, CASHOUT: 1 }).map(r => [r.stage, r.count, r.pct])).toEqual([['ACCESS', 4, 100], ['PERSISTENCE', 2, 50], ['CASHOUT_SETUP', 2, 50], ['CASHOUT', 1, 25]]);
    expect(funnelRows({ ACCESS: 0, PERSISTENCE: 0, CASHOUT_SETUP: 3, CASHOUT: 0 }).map(r => r.pct)).toEqual([0, 0, 0, 0]);
    expect(funnelRows(null)).toEqual([]);
  });
});

describe('recovery UI helpers (ATO-3 Task 15)', () => {
  it('the checklist mirrors the server order; only the next step is actionable', () => {
    expect(RECOVERY_CHECKLIST.map(r => r.action)).toEqual(['freeze', 'reverify', 'reset', 'rollback', 'release', 'unlock']);
    const rows = checklistRows('REVERIFIED', [{ to: 'OPENED' }, { to: 'FROZEN' }, { to: 'FROZEN' }, { to: 'REVERIFIED' }]);
    expect(rows.map(r => r.state)).toEqual(['done', 'done', 'next', 'pending', 'pending', 'pending']);
    expect(checklistRows('UNLOCKED', [{ to: 'FROZEN' }, { to: 'REVERIFIED' }, { to: 'RESET' }, { to: 'ROLLED_BACK' }, { to: 'RELEASED' }, { to: 'UNLOCKED' }]).every(r => r.state === 'done')).toBe(true);
    expect(checklistRows('CLOSED', [{ to: 'FROZEN' }]).map(r => r.state)).toEqual(['done', 'pending', 'pending', 'pending', 'pending', 'pending']);
  });
  it('the second-reviewer gate matches the server rules', () => {
    expect(secondReviewerNeeded('unlock', { step: 'RELEASED' })).toBe(true);
    expect(secondReviewerNeeded('rollback', { step: 'RESET', bankSelected: false })).toBe(false);
    expect(secondReviewerNeeded('rollback', { step: 'RESET', bankSelected: true })).toBe(true);
    expect(secondReviewerNeeded('close_false_positive', { step: 'OPENED' })).toBe(false);
    expect(secondReviewerNeeded('close_false_positive', { step: 'FROZEN' })).toBe(true);
    expect(secondReviewerNeeded('freeze', { step: 'OPENED' })).toBe(false);
  });
  it('errors read plainly; tokens are never shown in full', () => {
    expect(recoveryErrorText('second_reviewer_required')).toMatch(/different reviewer/);
    expect(recoveryErrorText('bank_not_restored')).toMatch(/restore the bank account/i);
    expect(recoveryErrorText('weird_code')).toBe('weird_code');
    expect(maskToken('tok-alice-0123456789abcdef')).toBe('tok-…ef');
    expect(maskToken('')).toBe('');
  });
  it('minor codes read plainly; a RESOLVED case has no next row', () => {
    for (const code of ['identity_not_found', 'not_frozen', 'invalid_window', 'invalid_source_case', 'invalid_request']) expect(recoveryErrorText(code)).not.toBe(code);
    const rows = checklistRows('REVERIFIED', [{ to: 'FROZEN' }, { to: 'REVERIFIED' }], 'RESOLVED');
    expect(rows.map(r => r.state)).toEqual(['done', 'done', 'pending', 'pending', 'pending', 'pending']);
  });
  it('final fix Minor 12: masked change values render readably (MFA objects are never [object Object])', () => {
    expect(fmtChangeValue({ enabled: true, method: 'totp' })).toBe('MFA on (totp)');
    expect(fmtChangeValue({ enabled: false, method: null })).toBe('MFA off');
    expect(fmtChangeValue('x***@example.test')).toBe('x***@example.test');
    expect(fmtChangeValue('****1111')).toBe('****1111');
    expect(fmtChangeValue(null)).toBe('—');
    expect(fmtChangeValue(undefined)).toBe('—');
  });
  it('final fix Minor 12: "False positive" is offered only at OPENED, FROZEN and REVERIFIED', () => {
    expect(['OPENED', 'FROZEN', 'REVERIFIED'].map(canCloseFalsePositive)).toEqual([true, true, true]);
    expect(['RESET', 'ROLLED_BACK', 'RELEASED', 'UNLOCKED', 'CLOSED', undefined].map(canCloseFalsePositive)).toEqual([false, false, false, false, false, false]);
  });
  it('final fix I1 / Minor 1: rollback selection is per field (all or nothing); a partial freeze at OPENED needs a second reviewer', () => {
    const groups = [
      { sessionId: 'S1', entries: [{ entryId: 'E1', field: 'email', compensated: false }, { entryId: 'B1', field: 'bank', compensated: false }] },
      { sessionId: 'S2', entries: [{ entryId: 'B2', field: 'bank', compensated: false }, { entryId: 'B0', field: 'bank', compensated: true }] }
    ];
    expect(toggleFieldSelection(groups, [], 'B1').sort()).toEqual(['B1', 'B2']);
    expect(toggleFieldSelection(groups, ['B1', 'B2', 'E1'], 'B2')).toEqual(['E1']);
    expect(toggleFieldSelection(groups, ['B1', 'B2'], 'E1').sort()).toEqual(['B1', 'B2', 'E1']);
    expect(toggleFieldSelection(groups, [], 'NOPE')).toEqual([]);
    expect(recoveryErrorText('field_selection_incomplete')).toMatch(/every change of that field/i);
    expect(secondReviewerNeeded('close_false_positive', { step: 'OPENED', recovering: true })).toBe(true);
    expect(secondReviewerNeeded('close_false_positive', { step: 'OPENED', recovering: false })).toBe(false);
  });
});
