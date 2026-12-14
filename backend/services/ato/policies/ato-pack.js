// backend/services/ato/policies/ato-pack.js
/**
 * ATO domain pack v1 (spec §7; plan ATO-2 ruling 2): the four prevention action policies.
 * ATO-4: TS-ATO-MODEL, a scoring-layer policy: its mode decides whether the ato-risk-v1 score blends into the effective band (raise-only above shadow); shadow records the score only.
 * TS-ATO-MODEL produces no action records, so ATO-3 recovery labels never reach it: it collects no promotion samples and any promotion is by override with a reason (preflight B-S1). All start in shadow and are
 * registered via initSafety({ packs: [MARKETPLACE_PACK, ATO_PACK] }); an existing row is never overwritten (the registry
 * upgrades only by packVersion). They are NOT content policies: their scope names a checkpoint ('account_action') and a
 * content type ('account_event') that no engine.check() call ever uses, so no cascade layer, verdict or paid call runs for
 * them. The registry still serves their mode, version history, promotion gates and mode-change audit. The prevention
 * executor (services/ato/executor.js) reads mode and version and applies spec §7: shadow records the would-have action,
 * flag records and alerts, escalate opens an analyst case, block applies STEP_UP / REVOKE_SESSION / PAYOUT_HOLD. LOCK is
 * never automatic: at block it opens a priority analyst case. Promotions are the user's (no task or controller changes a mode).
 */
export const ATO_ACTION_CHECKPOINT = 'account_action';
export const ATO_CONTENT_TYPE = 'account_event';
export const ATO_POLICY_IDS = Object.freeze({ STEP_UP: 'TS-ATO-STEP-UP', REVOKE_SESSION: 'TS-ATO-REVOKE-SESSION', PAYOUT_HOLD: 'TS-ATO-PAYOUT-HOLD', LOCK: 'TS-ATO-LOCK', MODEL: 'TS-ATO-MODEL' });
const PACK_VERSION = 1;
const scope = () => ({ checkpoints: [ATO_ACTION_CHECKPOINT], contentTypes: [ATO_CONTENT_TYPE] });
const base = { category: 'account_takeover', layers: ['rules'], severity: 'high', mode: 'shadow', packVersion: PACK_VERSION, owner: 'account-security' };

export const ATO_POLICIES = Object.freeze([
  {
    ...base, policyId: ATO_POLICY_IDS.STEP_UP, name: 'ATO step-up authentication', action: 'STEP_UP', automaticAtBlock: true, scope: scope(),
    description: 'Require an MFA step-up for a risky session or sensitive action (grey or high effective band).',
    constitution: 'Action policy (not a content policy). Fires on a login or sensitive change whose effective ATO band (score or kill chain) is grey or high. At block it issues a step-up challenge for the session.'
  },
  {
    ...base, policyId: ATO_POLICY_IDS.REVOKE_SESSION, name: 'ATO session revocation', action: 'REVOKE_SESSION', automaticAtBlock: true, scope: scope(),
    description: 'Revoke a session whose effective ATO band is high.',
    constitution: 'Action policy (not a content policy). Fires on an in-session event whose effective ATO band is high. At block it revokes the session.'
  },
  {
    ...base, policyId: ATO_POLICY_IDS.PAYOUT_HOLD, name: 'ATO payout hold', action: 'PAYOUT_HOLD', automaticAtBlock: true, scope: scope(),
    description: 'Hold a requested payout for 72 h (unless a case extends it) when its effective ATO band is grey or high.',
    constitution: 'Action policy (not a content policy). Fires on a payout request whose effective ATO band (score or kill chain) is grey or high. At block it holds the payout; the hold expires after 72 h unless an analyst case extends it.'
  },
  {
    ...base, policyId: ATO_POLICY_IDS.LOCK, name: 'ATO account lock (analyst only)', action: 'LOCK', automaticAtBlock: false, scope: scope(),
    description: 'Recommend locking the account when a high-band kill chain reaches cash-out setup. Never automatic: at escalate and block it opens a priority analyst case.',
    constitution: 'Action policy (not a content policy). Fires on a bank change or payout request when the effective ATO band is high and the kill chain reached CASHOUT_SETUP. The account is never locked automatically.'
  },
  {
    ...base, policyId: ATO_POLICY_IDS.MODEL, name: 'ATO model score blend (ato-risk-v1)', action: 'MODEL_BLEND', automaticAtBlock: false, scope: scope(),
    description: 'Blend the trained ato-risk-v1 score into the effective ATO band, raise-only. In shadow the model score is recorded beside the deterministic score and never changes a decision.',
    constitution: 'Scoring-layer policy (not a content policy and not an action). In shadow, draft or retired the model score is recorded on the event and on action records only. At flag, escalate or block the effective band becomes the higher of the deterministic effective band and the model band; the model can never lower a band (at flag this blends, unlike the usual record-and-alert meaning of flag). Triton unavailable or a missing model: the deterministic score decides (fail-open). It collects no labels (it produces no action records); any promotion is by override with a reason.'
  }
].map(p => Object.freeze(p)));

export const ATO_PACK = Object.freeze({ name: 'ato', policies: ATO_POLICIES, detectors: {} });
