// backend/services/kya/behaviour/constants.js — K3 wiring constants, defined once (plan K3 Task 1). What the core defines
// (features, families, reputation codes, the farm id prefix, the key fields) is imported from it.
import { FARM_ID_PREFIX, KEY_FIELD_KINDS } from '../../../agents/core/agent-identity/farm-detect.js';
import { REPUTATION_STATES } from '../../../agents/core/agent-identity/reputation.js';

import { CAMPAIGN_STATUSES } from '../k3-tables.js';

export { KEY_FIELD_KINDS, REPUTATION_STATES };

export const K3_ID_PREFIXES = Object.freeze({ behaviour: 'KBV-', campaign: FARM_ID_PREFIX, reputationEvent: 'KRE-' });
/** What links the principals of a farm (kya-farm-v2.json `linkKinds` chooses from these). */
export const INFRA_LINK_KINDS = Object.freeze(['instrument', 'device', 'destination']);
export const BEHAVIOUR_STATUSES = Object.freeze(['ok', 'partial', 'unavailable']);
export const MODEL_STATUSES = Object.freeze(['ok', 'unavailable']);
export const MODEL_BANDS = Object.freeze(['low', 'grey']);
export const DECISION_ACTIONS = Object.freeze(['allow', 'stepup', 'review', 'refuse']);
export { CAMPAIGN_STATUSES };
export const CAMPAIGN_CLOSED_REASONS = Object.freeze(['stale', 'evidence_gone', 'superseded']);
/** Everything `kya_behaviour.codes` can hold: the first two come from behaviourFeatures, the others from the observer. */
export const BEHAVIOUR_CODES = Object.freeze(['counts_invalid', 'facts_invalid', 'counters_unavailable', 'counter_capped', 'facts_unavailable', 'principal_missing', 'observer_timeout', 'event_out_of_time', 'stream_catching_up']);
export const DECISION_REASONS = Object.freeze(['kya_farm_raise', 'kya_farm_would_raise', 'kya_model_raise', 'kya_model_would_raise']);
/** What a reputation event was made from. */
export const REPUTATION_SOURCE_TYPES = Object.freeze(['verification', 'dispute', 'campaign']);
