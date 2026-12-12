// Spec §9 fixes 1 and 2: profile_updates rows carry updateType/fieldChanged (not changes.* / type), so the ATO agent's
// critical-change detection and the PayoutRisk agent's bank-change timing were always empty. Offline: db_ops is a stub.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rows = vi.hoisted(() => ({ profile_updates: [], sellers: [], payouts: [] }));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({
  ...(await importOriginal()),
  db_ops: {
    getAll: async (t) => (rows[t] || []).map(data => ({ data })),
    getById: async (t, _pk, id) => { const d = (rows[t] || []).find(r => r.sellerId === id); return d ? { data: d } : null; },
    query: async () => [], insert: async () => ({ changes: 1 }), update: async () => ({ changes: 1 }), upsert: async () => ({ changes: 1 }),
    delete: async () => ({ changes: 1 }), count: async () => 0, raw: async () => [], run: async () => ({ changes: 0 })
  }
}));
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ searchKnowledge: async () => [], addKnowledge: async () => {} }), default: {} }));
vi.mock('../../core/self-correction.js', () => ({ createSelfCorrection: () => ({}), default: {} }));

const { profileUpdateFields } = await import('../profile-update-fields.js');
const { ATODetectionAgent } = await import('../ato-detection-agent.js');
const { PayoutRiskAgent } = await import('../payout-risk-agent.js');

const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();

describe('profileUpdateFields', () => {
  it('reads updateType (any case), fieldChanged and legacy changes/type', () => {
    expect([...profileUpdateFields({ updateType: 'BANK_CHANGE', fieldChanged: 'bank' })]).toEqual(['bank']);
    expect([...profileUpdateFields({ updateType: 'email_change' })]).toEqual(['email']);
    expect([...profileUpdateFields({ fieldChanged: 'phone' })]).toEqual(['phone']);
    expect([...profileUpdateFields({ changes: { bankAccount: '****1', password: true } })].sort()).toEqual(['bank', 'password']);
    expect([...profileUpdateFields({ type: 'BANK_CHANGE' })]).toEqual(['bank']);
    expect(profileUpdateFields({ updateType: 'ADDRESS_CHANGE', fieldChanged: 'address' }).size).toBe(0);
    expect(profileUpdateFields(null).size).toBe(0);
  });
});

describe('fix 1: ATO agent get_session_risk_profile sees real profile updates', () => {
  beforeEach(() => {
    rows.sellers = [{ sellerId: 'SLR-FIX1', mfaEnabled: true, createdAt: '2025-01-01T00:00:00.000Z' }];
    rows.profile_updates = [
      { updateId: 'PUPD-1', sellerId: 'SLR-FIX1', updateType: 'BANK_CHANGE', fieldChanged: 'bank', createdAt: ago(1) },
      { updateId: 'PUPD-2', sellerId: 'SLR-FIX1', updateType: 'email_change', createdAt: ago(2) },
      { updateId: 'PUPD-3', sellerId: 'SLR-FIX1', updateType: 'ADDRESS_CHANGE', fieldChanged: 'address', createdAt: ago(1) },
      { updateId: 'PUPD-4', sellerId: 'SLR-OTHER', updateType: 'BANK_CHANGE', createdAt: ago(1) },
      { updateId: 'PUPD-5', sellerId: 'SLR-FIX1', updateType: 'PHONE_CHANGE', createdAt: ago(100) }
    ];
  });
  it('counts bank and email changes in the last 72 h for this seller only', async () => {
    const agent = new ATODetectionAgent();
    const r = await agent.tools.get('get_session_risk_profile').handler({ sellerId: 'SLR-FIX1' });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ recentCriticalChanges: 2, recentBankChange: true, recentEmailChange: true, recentPasswordChange: false, mfaEnabled: true });
    expect(r.data.riskScore).toBe(75);   // bank 25 + email 20 + two critical changes 30
  });
});

describe('fix 2: PayoutRisk check_bank_change_timing matches updateType rows', () => {
  beforeEach(() => {
    rows.payouts = [];
    rows.profile_updates = [
      { updateId: 'PUPD-7', sellerId: 'SLR-FIX2', updateType: 'BANK_CHANGE', fieldChanged: 'bank', createdAt: ago(3) },
      { updateId: 'PUPD-8', sellerId: 'SLR-FIX2', updateType: 'EMAIL_CHANGE', createdAt: ago(1) }
    ];
  });
  it('finds the bank change and flags it inside 48 h', async () => {
    const agent = new PayoutRiskAgent();
    const r = await agent.tools.get('check_bank_change_timing').handler({ sellerId: 'SLR-FIX2' });
    expect(r.success).toBe(true);
    expect(r.data.recentBankChange).toBe(true);
    expect(r.data.hoursSinceChange).toBeGreaterThan(2.9);
    expect(r.data.hoursSinceChange).toBeLessThan(3.1);
    expect(r.data.riskIndicator).toBe(true);
  });
  it('still honours legacy rows that carry type', async () => {
    rows.profile_updates = [{ updateId: 'PUPD-9', sellerId: 'SLR-FIX2', type: 'BANK_CHANGE', createdAt: ago(5) }];
    const r = await new PayoutRiskAgent().tools.get('check_bank_change_timing').handler({ sellerId: 'SLR-FIX2' });
    expect(r.data.recentBankChange).toBe(true);
  });
});
