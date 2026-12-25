// backend/services/kya/model/decision.js — the whole blend (plan K3 ruling R6): what a farm or the model makes of the base action. A
// raise turns allow into step-up and changes nothing else. In K3 the result is only recorded (ruling S4).
import { killSwitchOn } from '../../ato/constants.js';
import { KYA_MODEL_POLICY_ID } from '../policies/kya-pack.js';

const BLENDING = ['flag', 'escalate', 'block'];

/** `farm`: { status } of the farm the checkout belongs to; `mode`: that of TS-KYA-MODEL. */
export function blendDecision({ base, model = null, farm = null, mode = 'shadow' }) {
  const codes = [];
  if (farm?.status === 'ACTIVE') codes.push('farm');
  if (model?.status === 'ok' && model.band === 'grey') codes.push('model');
  if (base !== 'allow' || !codes.length) return { action: base, would: base, raised: false, reasons: [] };
  const live = BLENDING.includes(mode);
  return { action: live ? 'stepup' : base, would: 'stepup', raised: live, reasons: codes.map(c => (live ? `kya_${c}_raise` : `kya_${c}_would_raise`)) };
}

/** The mode the blend is given, from the safety runtime ({ registry, controls }) as it is now: `shadow` unless the registry says one
 *  that blends and the kill switch is known to be off. Never throws. */
export function modelPolicyMode(safety) {
  try {
    const mode = safety.registry.get(KYA_MODEL_POLICY_ID)?.mode;
    return BLENDING.includes(mode) && !killSwitchOn(safety.controls) ? mode : 'shadow';
  } catch { return 'shadow'; }
}
