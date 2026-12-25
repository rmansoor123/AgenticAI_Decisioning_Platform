import { describe, it, expect, vi } from 'vitest';

const cardSpy = vi.hoisted(() => vi.fn(() => ({ cards: [{ kind: 'payments_model' }], unavailable: [] })));
vi.mock('../model/card.js', () => ({ paymentsModelCards: cardSpy }));
const { paymentsGovernanceExtension } = await import('../governance/extension.js');

describe('extension model-card wiring (M1)', () => {
  it('passes the TS-PAY-MODEL registry mode and the kill-switch state through', () => {
    const get = vi.fn(() => ({ mode: 'flag' }));
    paymentsGovernanceExtension.modelCards({ registry: { get }, controls: { isKillSwitchOn: () => false } });
    expect(get).toHaveBeenCalledWith('TS-PAY-MODEL');
    expect(cardSpy).toHaveBeenLastCalledWith({ policyMode: 'flag', forcedShadow: false });
    paymentsGovernanceExtension.modelCards({ registry: { get }, controls: { isKillSwitchOn: () => true } });
    expect(cardSpy).toHaveBeenLastCalledWith({ policyMode: 'flag', forcedShadow: true });
  });
  it('unreadable controls force shadow and an unknown policy reads as unknown', () => {
    paymentsGovernanceExtension.modelCards({ registry: { get: () => null }, controls: null });
    expect(cardSpy).toHaveBeenLastCalledWith({ policyMode: 'unknown', forcedShadow: true });
  });
});
