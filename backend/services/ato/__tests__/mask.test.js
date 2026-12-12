import { describe, it, expect } from 'vitest';
import { maskEmail, maskPhone, maskBank, maskMfa, maskChangeValue, maskIdentity } from '../mask.js';

describe('masking (R9)', () => {
  it('masks emails, phones, bank values and MFA', () => {
    expect(maskEmail('slr-ab12@example.test')).toBe('s***@example.test');
    expect(maskEmail(null)).toBeNull();
    expect(maskEmail('garbage')).toBe('***');
    expect(maskPhone('+1-555-0134')).toBe('***-**34');
    expect(maskPhone(null)).toBeNull();
    expect(maskBank({ token: 'btok_secret_123', last4: '4321' })).toBe('****4321');
    expect(maskBank({ token: 'x' })).toBe('****');
    expect(maskMfa({ enabled: true, method: 'sms', enrolledAt: 'x' })).toEqual({ enabled: true, method: 'sms' });
    expect(maskChangeValue('bank', { token: 'btok_secret_123', last4: '9' })).toBe('****');
    expect(maskChangeValue('address', 'x')).toBeNull();
  });
  it('maskIdentity never returns the raw email, phone or bank token', () => {
    const m = maskIdentity({ sellerId: 'SLR-1', country: 'US', email: 'slr-1@example.test', phone: '+1-555-0101', mfa: { enabled: false, method: null }, bank: { token: 'btok_secret_123', last4: '1111' }, state: 'ACTIVE', passwordChangedAt: '2026-10-01T00:00:00.000Z', runId: 'R', simulated: true });
    expect(JSON.stringify(m)).not.toMatch(/slr-1@|0101|btok_secret/);
    expect(m).toMatchObject({ sellerId: 'SLR-1', email: 's***@example.test', phone: '***-**01', bank: '****1111', state: 'ACTIVE', simulated: true });
  });
});
