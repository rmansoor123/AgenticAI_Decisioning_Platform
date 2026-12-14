import { describe, it, expect, vi } from 'vitest';
import { fmtTime, factorsText, histogramBinBand, RECOVERY_CHECKLIST, checklistRows, secondReviewerNeeded, recoveryErrorText, maskToken, fmtChangeValue, canCloseFalsePositive, toggleFieldSelection, CAMPAIGN_STATUS_CLASS, infraLabel, toGraphData, benchmarkRows, BENCHMARK_CONFIG_LABELS, fmtPct, fmtUsd, escapeHtml, campaignClosedText } from '../../../../src/components/ato/atoFormat.js';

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

describe('ATO-4 UI helpers', () => {
  it('infrastructure labels show the kind and the key prefix only', () => {
    expect(infraLabel({ kind: 'bank', key: 'bank:0123456789ab', net: null })).toBe('Payout account · 0123456789ab');
    expect(infraLabel({ kind: 'ip', key: 'ip:abcdefabcdef', net: 'vpn' })).toBe('IP (vpn) · abcdefabcdef');
    expect(infraLabel({ kind: 'nope', key: 'x', net: null })).toBe('—');
  });
  it('toGraphData keeps nodes and links the API returned and drops links to unknown nodes', () => {
    const g = toGraphData({ nodes: [{ id: 'acct:SLR-1', kind: 'account', label: 'SLR-1' }, { id: 'infra:bank:0123456789ab', kind: 'bank', label: 'bank:0123456789ab' }], links: [{ source: 'acct:SLR-1', target: 'infra:bank:0123456789ab' }, { source: 'acct:SLR-9', target: 'infra:bank:0123456789ab' }] });
    expect(g.nodes).toHaveLength(2);
    expect(g.links).toEqual([{ source: 'acct:SLR-1', target: 'infra:bank:0123456789ab' }]);
    expect(toGraphData(null)).toEqual({ nodes: [], links: [] });
  });
  it('benchmarkRows: one row per metric with a value per configuration', () => {
    const cfg = (detected) => ({ detection: { byType: { phishing: { labels: 6, detected, rate: detected / 6, ttdSeconds: { median: 30, p90: 60 } } }, accountTakeover: { labels: 24, detected: detected + 18, rate: (detected + 18) / 24 } }, cashout: { withCashout: 24, stoppedBeforeCashout: 24 }, payoutHeldUsd: 1000, attackPayoutUsd: 1200, friction: { stepUpsPer1000BenignLogins: 197.5 }, falseLockRecommendations: 5, campaigns: { meanJaccard: 0.9, falseCampaigns: 1 }, spendUsd: 0 });
    const rows = benchmarkRows({ configs: { rules: cfg(5), rules_model: cfg(6) } });
    const at = rows.find(r => r.key === 'takeovers');
    expect(at.values).toEqual({ rules: '23/24 (95.8%)', rules_model: '24/24 (100.0%)' });
    expect(rows.find(r => r.key === 'type:phishing').values.rules).toBe('5/6 (83.3%)');
    expect(rows.find(r => r.key === 'friction').values.rules).toBe('197.5');
    expect(rows.find(r => r.key === 'held').values.rules).toBe('$1,000 of $1,200');
    expect(benchmarkRows(null)).toEqual([]);
    expect(Object.keys(BENCHMARK_CONFIG_LABELS)).toEqual(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all']);
  });
  it('benchmarkRows shows the honest numbers: false campaigns, per-type stop-before-cash-out (ring too), bank-change friction, model mismatch, paid cap', () => {
    const c = {
      detection: { byType: { takeover_ring: { labels: 18, detected: 16, rate: 0.8889, ttdSeconds: { median: 20, p90: 20 } } }, accountTakeover: { labels: 24, detected: 24, rate: 1 } },
      cashout: { withCashout: 24, stoppedBeforeCashout: 24, byType: { takeover_ring: { labels: 18, withCashout: 18, stoppedBeforeCashout: 17 }, credential_stuffing: { labels: 48, withCashout: 0, stoppedBeforeCashout: 0 } } },
      payoutHeldUsd: 10, attackPayoutUsd: 20, friction: { stepUpsPer1000BenignLogins: 3, benignStepUps: 4, benignHolds: 2, benignHeldUsd: 50, bankChange: { benignEvents: 10, benignWithAction: 3, wouldBeStepUps: 2 } },
      falseLockRecommendations: 7,
      campaigns: { attackCampaigns: 3, mixedCampaigns: 1, falseCampaigns: 2, supersededCampaigns: 1, staleCampaigns: 0, meanJaccard: 0.5 },
      model: { scoredEvents: 100, unscoredEvents: 4, vectorMismatch: 3 }, agent: { reviewed: 12, capRefused: 1, skippedBy: { rate_limit: 5 } },
      paid: { maxUsd: 1, allocatedUsd: 0.9, spentUsd: 0.42, capRefused: 0 }, spendUsd: 0.42
    };
    const rows = benchmarkRows({ configs: { all: c } });
    const v = (k) => rows.find(r => r.key === k)?.values.all;
    expect(v('stop:takeover_ring')).toBe('17/18 (94.4%)');
    expect(v('stop:credential_stuffing')).toBe('no cash-out');
    expect(v('falseCampaigns')).toBe('2');
    expect(v('mixedCampaigns')).toBe('1');
    expect(v('supersededCampaigns')).toBe('1');
    expect(v('falseLocks')).toBe('7');
    expect(v('bankFriction')).toBe('3/10 (30.0%), would-be step-ups 2');
    expect(v('vectorMismatch')).toBe('3');
    expect(v('agentReviewed')).toBe('12 (1 cap-refused)');
    expect(v('paid')).toBe('$0.42 spent of $1.00 cap');
  });
  it('percent and dollar formatting; HTML escaping; closed-campaign text', () => {
    expect(fmtPct(0.9583)).toBe('95.8%');
    expect(fmtPct(null)).toBe('—');
    expect(fmtUsd(1234.4)).toBe('$1,234');
    expect(escapeHtml('<img src=x onerror=1>&"\'')).toBe('&lt;img src=x onerror=1&gt;&amp;&quot;&#39;');
    expect(CAMPAIGN_STATUS_CLASS.ACTIVE).toContain('red');
    expect(campaignClosedText({ status: 'CLOSED', closedReason: 'superseded', supersededBy: 'CMP-AB12' })).toBe('closed: superseded by CMP-AB12');
    expect(campaignClosedText({ status: 'CLOSED', closedReason: 'stale', supersededBy: null })).toBe('closed: stale');
    expect(campaignClosedText({ status: 'ACTIVE' })).toBe('');
  });
});

describe('final fix minor 12 (Task 14 UI)', () => {
  it('limitationsNote flags a report whose limitations were cut by the open view (I2), and says nothing otherwise', async () => {
    const { limitationsNote } = await import('../../../../src/components/ato/atoFormat.js');
    expect(limitationsNote({ limitationsTruncated: true })).toMatch(/not all limitations/i);
    expect(limitationsNote({ limitationsTruncated: false })).toBe('');
    expect(limitationsNote(null)).toBe('');
  });
  it('govApi requestJson passes migrationRequired (and adminRequired) through on an API error; success returns data', async () => {
    const { requestJson, GovError } = await import('../../../../src/components/trust-safety/governance/govApi.js');
    const respond = (status, body) => vi.fn(async () => ({ ok: status < 400, status, text: async () => JSON.stringify(body) }));
    const saved = globalThis.fetch;
    try {
      globalThis.fetch = respond(503, { success: false, error: 'campaign store needs migration 025', migrationRequired: true });
      const e = await requestJson('/api/ato/security', '/campaigns').catch(x => x);
      expect(e).toBeInstanceOf(GovError);
      expect(e).toMatchObject({ status: 503, migrationRequired: true, adminRequired: false, message: 'campaign store needs migration 025' });
      globalThis.fetch = respond(401, { success: false, error: 'admin token required' });
      expect(await requestJson('/x', '/y').catch(x => x)).toMatchObject({ adminRequired: true, migrationRequired: false });
      globalThis.fetch = respond(200, { success: true, data: { ok: 1 } });
      expect(await requestJson('/x', '/y')).toEqual({ ok: 1 });
    } finally { globalThis.fetch = saved; }
  });
});
