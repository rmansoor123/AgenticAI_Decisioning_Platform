// backend/services/kya/ids.js — every KYA identifier (plan K1 ruling 15). Registry ids are pure functions of what they name
// (idempotent writes); request and event ids are random. All bodies are 16 letters A-P (core ids.js).
import { letterIdFor, randomLetterId } from '../../agents/core/agent-identity/ids.js';
import { ID_PREFIXES } from './constants.js';

/** Every part must be a non-empty string: a missing part would otherwise give a valid id shared by unrelated rows. */
function assertParts(...parts) {
  if (parts.some(p => typeof p !== 'string' || p === '')) throw Object.assign(new Error('id_seed_invalid'), { code: 'id_seed_invalid' });
}
function refId(prefix, kind, ...parts) {
  assertParts(...parts);
  return letterIdFor(prefix, [kind, ...parts].join(':'));
}
export const operatorIdFor = (rootThumbprint) => refId(ID_PREFIXES.operator, 'operator', rootThumbprint);
export const agentIdFor = (operatorId, agentRef) => refId(ID_PREFIXES.agent, 'agent', operatorId, agentRef);
export const keyRefFor = (thumbprint) => refId(ID_PREFIXES.key, 'key', thumbprint);
export const credentialIdFor = (thumbprint) => refId(ID_PREFIXES.credential, 'credential', thumbprint);
export const mandateIdFor = (digestHex) => refId(ID_PREFIXES.mandate, 'mandate', digestHex);
export const reservationIdFor = (mandateId, checkoutRef) => refId(ID_PREFIXES.reservation, 'reservation', mandateId, checkoutRef);
export const newRequestId = () => randomLetterId(ID_PREFIXES.request);
export const newEventId = () => randomLetterId(ID_PREFIXES.event);
/** The Signature-Agent value an operator's agents must send (plan K1 ruling 18): a quoted URL naming the operator's key
 *  directory, served by the admin API (public keys are admin-only, spec §4). */
export function signatureAgentFor(origin, operatorId) {
  assertParts(origin, operatorId);
  return `"${origin}/api/kya/operators/${operatorId}/key-directory"`;
}
/** The operator-chosen idempotency ref for an agent registration and the agent's checkout ref share one grammar. */
export const CLIENT_REF_RE = /^[A-Za-z0-9_-]{8,64}$/;
