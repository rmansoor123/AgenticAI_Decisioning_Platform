// backend/services/ato/governance/coverage-ato.js
/** ATO policies and controls mapped to the framework catalogue (plan ATO-4 ruling 19; spec §10). Tuple:
 *  [frameworkKey, itemId, 'covers' | 'partial', one-line note]. ATT&CK and SP 800-63B identifiers are unverified unless the
 *  catalogue says otherwise. */
const K = 'mitre_attack', B = 'nist_sp_800_63b', N = 'nist_ai_rmf';
const map = (kind, id, items) => ({ subject: { kind, id }, items });

export const ATO_CONTROLS = Object.freeze([
  { controlId: 'CTL-ATO-SCORER', name: 'Deterministic per-event account-security scoring (features.json, versioned weights)', module: 'agents/core/account-security/scorer.js' },
  { controlId: 'CTL-ATO-KILL-CHAIN', name: 'Per-account kill chain (access -> persistence -> cash-out setup -> cash-out)', module: 'agents/core/account-security/kill-chain.js' },
  { controlId: 'CTL-ATO-STEP-UP', name: 'Step-up challenge service (TOTP, SMS, push)', module: 'agents/core/account-security/step-up.js' },
  { controlId: 'CTL-ATO-RECOVERY', name: 'Analyst recovery with second reviewer and journal rollback', module: 'services/ato/recovery/service.js' },
  { controlId: 'CTL-ATO-NOTIFICATIONS', name: 'Security notifications to the account owner (including the previous contact)', module: 'services/ato/notifications/notifier.js' },
  { controlId: 'CTL-ATO-CAMPAIGNS', name: 'Cross-account campaign detection (keyed infrastructure counters, Neo4j graph)', module: 'services/ato/campaigns/service.js' },
  { controlId: 'CTL-ATO-MODEL-DRIFT', name: 'ato-risk-v1 shadow scoring with PSI drift monitoring', module: 'services/ato/model/model-scorer.js' }
]);

export const ATO_COVERAGE = Object.freeze([
  map('policy', 'TS-ATO-STEP-UP', [[K, 'T1078', 'partial', 'step-up when valid credentials are used from a risky context'], [K, 'T1566', 'partial', 'a phished password alone does not pass a second factor'], [B, '7.2', 'covers', 'reauthentication of risky sessions and sensitive changes'], [B, '4.2', 'partial', 'a second factor at the risky moment']]),
  map('policy', 'TS-ATO-REVOKE-SESSION', [[K, 'T1539', 'partial', 'a stolen session is revoked on high risk'], [K, 'T1550.004', 'covers', 'cookie replay from a new device is revoked'], [B, '7.1', 'partial', 'session bound to device and network signals']]),
  map('policy', 'TS-ATO-PAYOUT-HOLD', [[K, 'T1657', 'covers', 'payouts held before money leaves'], [K, 'T1098', 'partial', 'payout account change followed by a payout']]),
  map('policy', 'TS-ATO-LOCK', [[K, 'T1098', 'partial', 'lock recommended when the chain reaches cash-out setup'], [K, 'T1531', 'partial', 'an analyst case opens before the owner is locked out']]),
  map('policy', 'TS-ATO-MODEL', [[K, 'T1078', 'partial', 'learned risk over the same signals (shadow)'], [N, 'MEASURE 2.4', 'partial', 'model drift (PSI) monitored in production'], [N, 'MEASURE 2.5', 'partial', 'held-out campaign evaluation'], [N, 'MANAGE 2.4', 'partial', 'shadow until a human promotes it; the kill switch forces shadow']]),
  map('control', 'CTL-ATO-SCORER', [[K, 'T1110', 'partial', 'failure velocity per account, IP and device'], [B, '5.2.2', 'partial', 'failed-attempt velocity is a scored signal (not throttling itself)']]),
  map('control', 'CTL-ATO-KILL-CHAIN', [[K, 'T1098', 'partial', 'persistence changes advance the chain'], [K, 'T1657', 'partial', 'bank change then payout within 72 h']]),
  map('control', 'CTL-ATO-STEP-UP', [[K, 'T1621', 'partial', 'push step-up does not stop MFA fatigue (TOTP / number matching would)'], [B, '5.1.3.3', 'partial', 'SMS is a restricted authenticator']]),
  map('control', 'CTL-ATO-RECOVERY', [[B, '6.1.2.3', 'partial', 'factors re-bound after identity re-verification'], [K, 'T1531', 'partial', 'owner access restored by analysts'], [K, 'T1451', 'partial', 'SIM-swap takeovers recovered (phone rolled back)']]),
  map('control', 'CTL-ATO-NOTIFICATIONS', [[B, '8.2', 'partial', 'owner notified of security events, including the previous address']]),
  map('control', 'CTL-ATO-CAMPAIGNS', [[K, 'T1110.004', 'covers', 'stuffing infrastructure shared across accounts'], [K, 'T1110.003', 'partial', 'spraying from shared anonymising infrastructure'], [K, 'T1657', 'partial', 'one payout account receiving from several accounts']]),
  map('control', 'CTL-ATO-MODEL-DRIFT', [[N, 'MEASURE 2.4', 'covers', 'PSI per feature and score shift on an admin route']])
]);

export const ATO_NOTES = Object.freeze([
  'ATT&CK and SP 800-63B identifiers are unverified unless the catalogue marks them verified (no offline source in the repository).',
  'Push step-up does not stop MFA fatigue (T1621): the victim already approves pushes.',
  'Every ATO policy is in shadow unless a human promoted it; coverage describes capability, not enforcement.'
]);
