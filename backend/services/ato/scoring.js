// backend/services/ato/scoring.js
/** Seller wiring of the scoring core: versioned weights (config/ato-weights-v1.json) and bands from the ThresholdManager
 *  for the ATO agent (plan ATO-1 ruling 3). A ThresholdManager failure falls back to the agent's 31/66 bands. */
import { readFileSync } from 'fs';
import { validateWeights, bandsFromThresholds, DEFAULT_BANDS } from '../../agents/core/account-security/scorer.js';
import { scoreAuthEvent } from '../../agents/core/account-security/score-event.js';
import { getThresholdManager } from '../../agents/core/threshold-manager.js';

export const ATO_AGENT_ID = 'ATO_DETECTION';
// The active weights file (plan ATO-2 ruling 3): switched to ato-weights-v2.json by Task 4 only when the held-out targets
// are met. ATO_WEIGHTS_V1 stays loadable for comparisons and for tests that pin ATO-1 numbers.
export const ACTIVE_WEIGHTS_FILE = 'ato-weights-v1.json';
const WEIGHTS_V1_URL = new URL('./config/ato-weights-v1.json', import.meta.url);
const WEIGHTS_URL = new URL(`./config/${ACTIVE_WEIGHTS_FILE}`, import.meta.url);

/** Reads and validates a weights file; failures carry a code (ENOENT, weights_parse, weights_schema) that boot reports as
 *  weights_invalid:<code> (m8: boot imports this module lazily, so a bad file never stops the gateway). */
export function loadAtoWeights(url = WEIGHTS_URL) {
  const text = readFileSync(url, 'utf8');
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { throw Object.assign(new Error('weights file is not valid JSON', { cause: err }), { code: 'weights_parse' }); }
  try { return Object.freeze(validateWeights(parsed)); } catch (err) { throw Object.assign(err, { code: 'weights_schema' }); }
}
export const ATO_WEIGHTS = loadAtoWeights();
export const ATO_WEIGHTS_V1 = loadAtoWeights(WEIGHTS_V1_URL);

export function createAtoScorer({ weights = ATO_WEIGHTS, getThresholds = () => getThresholdManager().getThresholds(ATO_AGENT_ID) } = {}) {
  const bands = () => {
    try { return bandsFromThresholds(getThresholds()); } catch { return { ...DEFAULT_BANDS }; }
  };
  return { weights, bands, score: (event, accountId, history) => scoreAuthEvent({ event, accountId, history, weights, bands: bands() }) };
}
