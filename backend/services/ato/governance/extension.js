// backend/services/ato/governance/extension.js
/** The ATO governance extension (plan ATO-4 ruling 19, minor D-m11): coverage, controls, notes, the ATO fairness scope and the
 *  ato-risk-v1 model card, handed to the trust-safety governance layer by the gateway (composition root) like a policy pack,
 *  so trust-safety never imports services/ato. */
import { ATO_CONTROLS, ATO_COVERAGE, ATO_NOTES } from './coverage-ato.js';
import { loadAtoChecks, ATO_FAIRNESS_RATES } from './fairness-source.js';
import { atoModelCards } from '../model/card.js';
import { ATO_POLICY_IDS } from '../policies/ato-pack.js';

/** The effective mode, as the executor reads it: kill switch on, or controls missing / unreadable -> forced shadow (fail safe). */
function killSwitchOn(controls) {
  try { return typeof controls?.isKillSwitchOn !== 'function' || controls.isKillSwitchOn() !== false; } catch { return true; }
}

export const atoGovernanceExtension = Object.freeze({
  name: 'ato',
  coverage: ATO_COVERAGE,
  controls: ATO_CONTROLS,
  notes: ATO_NOTES,
  fairnessScope: Object.freeze({ scope: 'ato', load: loadAtoChecks, rates: ATO_FAIRNESS_RATES }),
  /** The model card's status follows the live TS-ATO-MODEL mode in the registry (D-m5). */
  modelCards: ({ registry, controls } = {}) => atoModelCards({ policyMode: registry?.get?.(ATO_POLICY_IDS.MODEL)?.mode ?? 'unknown', forcedShadow: killSwitchOn(controls) })
});
