// backend/services/ato/scoring.js
/** Seller wiring of the scoring core: versioned weights (config/ato-weights-v1.json) and bands from the ThresholdManager
 *  for the ATO agent (plan ATO-1 ruling 3). A ThresholdManager failure falls back to the agent's 31/66 bands. */
import { readFileSync } from 'fs';
import { validateWeights, bandsFromThresholds, DEFAULT_BANDS } from '../../agents/core/account-security/scorer.js';
import { scoreAuthEvent } from '../../agents/core/account-security/score-event.js';
import { getThresholdManager } from '../../agents/core/threshold-manager.js';

export const ATO_AGENT_ID = 'ATO_DETECTION';
export const ATO_WEIGHTS = Object.freeze(validateWeights(JSON.parse(readFileSync(new URL('./config/ato-weights-v1.json', import.meta.url), 'utf8'))));

export function createAtoScorer({ weights = ATO_WEIGHTS, getThresholds = () => getThresholdManager().getThresholds(ATO_AGENT_ID) } = {}) {
  const bands = () => {
    try { return bandsFromThresholds(getThresholds()); } catch { return { ...DEFAULT_BANDS }; }
  };
  return { weights, bands, score: (event, accountId, history) => scoreAuthEvent({ event, accountId, history, weights, bands: bands() }) };
}
