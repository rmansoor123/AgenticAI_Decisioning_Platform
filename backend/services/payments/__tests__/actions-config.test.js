import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { ACTIVE_ACTIONS_FILE, ACTIONS_CONFIG, loadActionsConfig } from '../actions-config.js';
import { POLICY_BY_ACTION } from '../policies/payments-pack.js';
import { PARAMS } from '../../../agents/core/payment-risk/features.js';

const tmp = (text) => { const d = mkdtempSync(path.join(tmpdir(), 'payacts-')); const f = path.join(d, 'x.json'); writeFileSync(f, text); return pathToFileURL(f); };

describe('pay-actions config', () => {
  it('the active file is v1, frozen, and every action maps to a TS-PAY policy', () => {
    expect(ACTIVE_ACTIONS_FILE).toBe('pay-actions-v1.json');
    expect(ACTIONS_CONFIG.version).toBe('pay-actions-v1');
    expect(Object.isFrozen(ACTIONS_CONFIG.rules[3].triggers[0])).toBe(true);
    for (const r of ACTIONS_CONFIG.rules) expect(POLICY_BY_ACTION[r.action]).toMatch(/^TS-PAY-/);
  });
  it('v1 priors are the ruling-7 values (device and BIN holds equal pay-weights-v0 floors)', () => {
    const hold = ACTIONS_CONFIG.rules.find(r => r.action === 'velocity_hold');
    expect(hold.triggers.map(t => [t.kind, t.feature, t.rawGte, t.ttlMinutes, t.smallAmountOnly === true])).toEqual([
      ['device', 'device_cards_h24', 6, 1440, false], ['bin', 'bin_small_m15', 10, 60, true], ['card', 'declines_card_h24', 3, 1440, false]]);
    expect(ACTIONS_CONFIG.rules.filter(r => r.bands).map(r => [r.action, r.bands])).toEqual([['require_3ds', ['grey']], ['manual_review', ['high']], ['decline', ['critical']]]);
    expect(PARAMS.smallAmount).toBe(5);
  });
  it('M5 the version must equal the file name', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'payacts-'));
    const f = path.join(d, 'pay-actions-v9.json');
    writeFileSync(f, JSON.stringify({ ...ACTIONS_CONFIG, version: 'pay-actions-v1' }));
    expect(() => loadActionsConfig(pathToFileURL(f))).toThrow(expect.objectContaining({ code: 'actions_schema' }));
    writeFileSync(f, JSON.stringify({ ...ACTIONS_CONFIG, version: 'pay-actions-v9' }));
    expect(loadActionsConfig(pathToFileURL(f)).version).toBe('pay-actions-v9');
  });
  it('codes: parse and schema errors', () => {
    expect(() => loadActionsConfig(tmp('{'))).toThrow(expect.objectContaining({ code: 'actions_parse' }));
    expect(() => loadActionsConfig(tmp(JSON.stringify({ version: 'pay-actions-x', rules: [] })))).toThrow(expect.objectContaining({ code: 'actions_schema' }));
  });
});
