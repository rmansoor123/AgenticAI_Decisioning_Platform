// backend/services/kya/governance/extension.js — the KYA governance extension (plan K4 Task 6), handed to trust-safety by the gateway,
// so trust-safety never imports services/kya. The cards read definition files that throw when they are broken; they are loaded
// guarded, so that such a file costs its card and not the gateway.
import { KYA_CONTROLS, KYA_COVERAGE, KYA_NOTES } from './coverage-kya.js';
import { KYA_FAIRNESS_DIMENSIONS, KYA_FAIRNESS_RATES, loadKyaChecks } from './fairness-source.js';
import { KYA_MODEL_POLICY_ID } from '../policies/kya-pack.js';
import { killSwitchOn } from '../../ato/constants.js';

const guarded = (load) => load().catch(() => null);
const modelCard = await guarded(() => import('../model/card.js'));
const ruleCard = await guarded(() => import('./rule-card.js'));

function ruleCards() {
  try { return { cards: [ruleCard.liabilityRuleCard()], unavailable: [] }; }
  catch { return { cards: [], unavailable: [{ kind: 'kya_rules', reason: 'rule card unavailable (the rules file cannot be read)' }] }; }
}

export const kyaGovernanceExtension = Object.freeze({
  name: 'kya',
  coverage: KYA_COVERAGE,
  controls: KYA_CONTROLS,
  notes: KYA_NOTES,
  fairnessScope: Object.freeze({ scope: 'kya', load: loadKyaChecks, rates: KYA_FAIRNESS_RATES, dimensions: KYA_FAIRNESS_DIMENSIONS, subjectLabel: 'operators' }),
  modelCards({ registry, controls } = {}) {
    const model = modelCard
      ? modelCard.kyaModelCards({ policyMode: registry?.get?.(KYA_MODEL_POLICY_ID)?.mode ?? 'unknown', forcedShadow: killSwitchOn(controls) })
      : { cards: [], unavailable: [{ kind: 'kya_model', reason: 'model card unavailable (its definitions cannot be read)' }] };
    const rules = ruleCards();
    return { cards: [...model.cards, ...rules.cards], unavailable: [...model.unavailable, ...rules.unavailable] };
  }
});
