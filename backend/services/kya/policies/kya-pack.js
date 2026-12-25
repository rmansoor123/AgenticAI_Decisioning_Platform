// backend/services/kya/policies/kya-pack.js
/**
 * KYA domain pack v1 (plan K2 Task 2): the four policies on an agent's checkout. All start in shadow and are registered at boot
 * by register-pack.js, after initSafety and the Payments pack; an existing row is never overwritten. They are action policies, not
 * content policies: no engine.check() call uses their checkpoint ('kya_action') or content type ('agent_checkout'), so no
 * detector, verdict or paid call runs for them. The registry serves their mode, version history, promotion gates and audit;
 * the executor (services/kya/executor.js) does what the mode says. Promotions are the user's.
 * K3 adds a fifth row, TS-KYA-MODEL: a policy of the scoring, not an action, so it is in none of the lists the executor uses.
 */
export const KYA_ACTION_CHECKPOINT = 'kya_action';
export const KYA_CONTENT_TYPE = 'agent_checkout';
export const KYA_POLICY_IDS = Object.freeze({ REFUSE: 'TS-KYA-REFUSE', STEPUP: 'TS-KYA-STEPUP', REVIEW: 'TS-KYA-REVIEW', RESTRICT: 'TS-KYA-RESTRICT' });
const scope = () => ({ checkpoints: [KYA_ACTION_CHECKPOINT], contentTypes: [KYA_CONTENT_TYPE] });
const base = { category: 'agent_commerce', layers: ['rules'], severity: 'high', mode: 'shadow', packVersion: 1, owner: 'kya', automaticAtBlock: true };

export const KYA_POLICIES = Object.freeze([
  {
    ...base, policyId: KYA_POLICY_IDS.REFUSE, name: 'KYA refuse checkout', action: 'refuse_checkout', scope: scope(),
    description: 'Refuse an agent checkout whose verification is invalid.',
    constitution: 'Action policy (not a content policy). Fires on an agent checkout whose verification result is invalid: a failed signature, a replay, a dead key or a purchase outside its mandate. At block the checkout is not submitted for payment.'
  },
  {
    ...base, policyId: KYA_POLICY_IDS.STEPUP, name: 'KYA principal confirmation', action: 'principal_confirmation', scope: scope(),
    description: 'Ask the principal to confirm an agent checkout that could not be verified.',
    constitution: 'Action policy (not a content policy). Fires on an agent checkout whose verification result is unverified: no signature, an unknown key, an operator or agent that is not active, or a check that could not run. At block the checkout waits for the principal and is not submitted for payment.'
  },
  {
    ...base, policyId: KYA_POLICY_IDS.REVIEW, name: 'KYA hijack review', action: 'manual_review', scope: scope(),
    description: 'Send an agent checkout with hijack signals to manual review.',
    constitution: 'Action policy (not a content policy). Fires on an agent checkout whose hijack level reaches the configured level: the agent read a page carrying injected instructions before buying. At block the review is recorded as executed; the checkout is still submitted for payment.'
  },
  {
    ...base, policyId: KYA_POLICY_IDS.RESTRICT, name: 'KYA operator restriction', action: 'recommend_restriction', automaticAtBlock: false, scope: scope(),
    description: 'Recommend restricting an operator after repeated invalid verifications.',
    constitution: 'Action policy (not a content policy). Fires when one operator reaches the configured number of invalid verifications in the configured window, at most once per operator and UTC day. It is a recommendation in every mode, block included: only an analyst restricts an operator.'
  }
].map(p => Object.freeze(p)));

/** Plan K3 (rulings R6, S4): its mode decides what the blend of farm and model writes on a behaviour row (model/decision.js). */
export const KYA_MODEL_POLICY_ID = 'TS-KYA-MODEL';
export const KYA_MODEL_POLICY = Object.freeze({
  ...base, policyId: KYA_MODEL_POLICY_ID, name: 'KYA farm and model blend (kya-risk-v1)', action: 'model_blend', automaticAtBlock: false, scope: scope(),
  description: 'Record that an allowed agent checkout should be confirmed by its principal, because it belongs to an active farm or kya-risk-v1 scores it grey. Promoting it adds no enforcement yet: the result is only recorded.',
  constitution: 'Scoring policy (neither a content policy nor an action). A farm or a grey model score can turn allow into step-up and changes nothing else: it never lowers an action and never causes a review or a refusal. In shadow, draft or retired, with the kill switch on or an unreadable mode, the behaviour row says what would have been raised; at flag, escalate or block it says that it was raised. In every mode this is a record made after the checkout was handed over, so a promotion adds no enforcement and no checkout is stepped up. Without a model the farm alone counts.'
});

export const KYA_PACK = Object.freeze({ name: 'kya', policies: Object.freeze([...KYA_POLICIES, KYA_MODEL_POLICY]), detectors: Object.freeze({}) });
