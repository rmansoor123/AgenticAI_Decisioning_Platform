// backend/services/kya/behaviour/constants.js — K3 wiring constants, defined once (plan K3 Task 1). What the core defines
// (features, families, reputation codes, the farm id prefix, the key fields) is imported from it.
import { FARM_ID_PREFIX, KEY_FIELD_KINDS } from '../../../agents/core/agent-identity/farm-detect.js';

export { KEY_FIELD_KINDS };

export const K3_ID_PREFIXES = Object.freeze({ behaviour: 'KBV-', campaign: FARM_ID_PREFIX, reputationEvent: 'KRE-' });
/** What links the principals of a farm (kya-farm-v1.json `linkKinds` chooses from these). */
export const INFRA_LINK_KINDS = Object.freeze(['instrument', 'device', 'destination']);
export const BEHAVIOUR_STATUSES = Object.freeze(['ok', 'partial', 'unavailable']);
export const MODEL_STATUSES = Object.freeze(['ok', 'unavailable']);
export const MODEL_BANDS = Object.freeze(['low', 'grey']);
export const DECISION_ACTIONS = Object.freeze(['allow', 'stepup', 'review', 'refuse']);
export const CAMPAIGN_STATUSES = Object.freeze(['ACTIVE', 'CLOSED']);
export const CAMPAIGN_CLOSED_REASONS = Object.freeze(['stale', 'evidence_gone', 'superseded']);
export const REPUTATION_STATES = Object.freeze(['rated', 'unrated']);
