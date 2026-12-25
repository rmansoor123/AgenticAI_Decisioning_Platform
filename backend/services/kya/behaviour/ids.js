// backend/services/kya/behaviour/ids.js — the K3 identifiers (plan K3 Task 4): pure functions of what they name, so writing the
// same thing twice gives one row.
import { letterIdFor } from '../../../agents/core/agent-identity/ids.js';
import { K3_ID_PREFIXES } from './constants.js';

const refId = (prefix, kind, ...parts) => {
  if (parts.some(p => typeof p !== 'string' || p === '')) throw Object.assign(new Error('id_seed_invalid'), { code: 'id_seed_invalid' });
  return letterIdFor(prefix, [kind, ...parts].join(':'));
};
export const behaviourIdFor = (requestId) => refId(K3_ID_PREFIXES.behaviour, 'behaviour', requestId);
export const reputationEventIdFor = (operatorId, code, source) => refId(K3_ID_PREFIXES.reputationEvent, 'reputation', operatorId, code, source);
