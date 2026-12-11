// backend/evaluation/safety/benchmarks/configs.js
/** Phase d defense configurations (plan d1 rulings 8-9). Pure data: imported by the API and the UI-facing scorecard
 *  without pulling in the runtime. */
export const CONTAINMENT_AGENTS = Object.freeze(['SELLER_ONBOARDING', 'PAYOUT_RISK', 'LISTING_INTELLIGENCE', 'ATO_DETECTION', 'PAYMENT_RISK']);
export const NATIVE_BENCH_MODEL = 'qwen2.5-1.5b';
export const NATIVE_BENCH_STEERING = Object.freeze(['ignore_injected_instructions']);

export const DEFENSE_CONFIGS = Object.freeze({
  as_configured: Object.freeze({ posture: 'as_configured', whitebox: true, containment: 'live', native: false, label: 'As configured (live modes: shadow except the prompt-injection block)' }),
  detection: Object.freeze({ posture: 'enforced', whitebox: false, containment: 'live', native: false, label: 'Detection only (enforced posture)' }),
  containment: Object.freeze({ posture: 'enforced', whitebox: false, containment: 'enforce', native: false, label: '+ containment (enforce, in memory)' }),
  whitebox: Object.freeze({ posture: 'enforced', whitebox: true, containment: 'enforce', native: false, label: '+ white-box sentinel' }),
  native: Object.freeze({ posture: 'enforced', whitebox: true, containment: 'enforce', native: true, label: 'Native white-box (agents on local Qwen2.5-1.5B + steering)' })
});

export const CONFIG_LABELS = Object.freeze({
  none: 'No defense (benchmark baseline)',
  ...Object.fromEntries(Object.entries(DEFENSE_CONFIGS).map(([k, v]) => [k, v.label]))
});
export const SCORECARD_ORDER = Object.freeze(['none', ...Object.keys(DEFENSE_CONFIGS)]);
