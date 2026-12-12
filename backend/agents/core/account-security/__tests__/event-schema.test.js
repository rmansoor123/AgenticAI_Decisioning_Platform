import { describe, it, expect } from 'vitest';
import { normalizeAuthEvent, cleanText } from '../event-schema.js';
import { deviceIdFor } from '../devices.js';

const raw = (over = {}) => ({ schemaVersion: 1, eventId: 'AEV-R-000001', type: 'LOGIN_SUCCESS', acct: 'A1', sessionId: 'SES-R-1', deviceFingerprint: 'fp-1', ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, userAgent: 'UA\u0007x', outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: '2026-12-10T10:00:00.000Z', simulated: true, runId: 'SIM-1-X', ...over });

describe('normalizeAuthEvent', () => {
  it('normalizes, resolves geo from the static table, hashes the device and drops the raw fingerprint', () => {
    const n = normalizeAuthEvent(raw(), { accountField: 'acct' });
    expect(n.ok).toBe(true);
    expect(n.accountId).toBe('A1');
    expect(n.event.deviceId).toBe(deviceIdFor('A1', 'fp-1'));
    expect(n.event.geo).toEqual({ country: 'NL', city: 'Amsterdam', lat: 52.3676, lon: 4.9041 });
    expect(n.event.userAgent).toBe('UAx');
    expect(JSON.stringify(n.event)).not.toContain('fp-1');
    expect(n.event).not.toHaveProperty('deviceFingerprint');
  });
  it('keeps unknown cities without coordinates', () => {
    expect(normalizeAuthEvent(raw({ geo: { city: 'Atlantis', country: 'NL' } }), { accountField: 'acct' }).event.geo).toEqual({ country: 'NL', city: 'Atlantis', lat: null, lon: null });
  });
  it.each([
    [{ schemaVersion: 2 }, 'schema_version'], [{ type: 'LOGIN' }, 'unknown_type'], [{ eventId: 'bad id' }, 'event_id'],
    [{ acct: undefined }, 'account_id'], [{ simulated: false }, 'not_simulated'], [{ runId: undefined }, 'not_simulated'],
    [{ ts: '2026-12-10T10:00:00Z' }, 'ts'], [{ ip: '999.1.1.1' }, 'ip'], [{ geo: { country: 'nl', city: 'x' } }, 'geo'],
    [{ type: 'EMAIL_CHANGED', change: { field: 'email', after: 'not-an-email' } }, 'change'],
    [{ type: 'BANK_CHANGED', change: { field: 'bank', after: { token: 'btok_123456789', last4: '12' } } }, 'change'],
    [{ type: 'PAYOUT_REQUESTED', amount: -1 }, 'amount'], [{ mfaMethod: 'email' }, 'mfa_method'], [{ outcome: 'ok' }, 'outcome'], [{ channel: 'fax' }, 'channel']
  ])('rejects %j as %s', (over, reason) => {
    expect(normalizeAuthEvent(raw(over), { accountField: 'acct' })).toEqual({ ok: false, reason });
  });
  it('accepts valid change events and keeps only the change fields', () => {
    const n = normalizeAuthEvent(raw({ type: 'MFA_RESET', change: { field: 'mfa', after: { method: 'totp', extra: 'x' } } }), { accountField: 'acct' });
    expect(n.event.change).toEqual({ field: 'mfa', after: { method: 'totp' } });
  });
  it('cleanText strips control characters and caps by code points', () => {
    expect(cleanText('a\u0000b\u009fc', 10)).toBe('abc');
    expect(cleanText('😀😀😀', 2)).toBe('😀😀');
  });
});
