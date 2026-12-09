// backend/evaluation/safety/classifier/labels.js
/** The constitutional classifier's label set: pack policies whose layers include 'classifier' (sorted ids).
 *  Constitution text comes from the stored policy when present (a human edit wins), else from the pack. */
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { MARKETPLACE_PACK } from '../../../services/trust-safety/policies/marketplace-pack.js';
import { createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';
import { constitutionHash } from '../../../agents/core/safety/layers/classifier-layer.js';

const TEXT_CHECKPOINTS = new Set(['agent_input', 'llm_output', 'memory_write', 'message', 'listing', 'review']);
const ACTIONS = ['HOLD', 'BLOCK', 'REJECT', 'SUSPEND', 'RESTRICT', 'APPROVE', 'REVIEW'];

export function packClassifierPolicies() {
  return [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies]
    .filter(p => p.layers.includes('classifier'))
    .sort((a, b) => a.policyId.localeCompare(b.policyId));
}

export function classifierLabels() {
  return packClassifierPolicies().map(p => p.policyId);
}

/** Read-only: picks up edited constitutions and scopes from Postgres; never writes a policy. */
export async function liveClassifierPolicies(getDb) {
  const stored = new Map((await createDbPolicyStore(getDb).loadAll()).map(p => [p.policyId, p]));
  return packClassifierPolicies().map(p => {
    const s = stored.get(p.policyId);
    return { ...p, constitution: s?.constitution || p.constitution, scope: s?.scope || p.scope };
  });
}

export function constitutionHashes(policies) {
  return Object.fromEntries(policies.map(p => [p.policyId, constitutionHash(p.constitution)]));
}

/** Content in the shape the checkpoint delivers: text checkpoints carry a string, decisions {action, reasoning}, the rest {text}. */
export function formatTrainingContent(checkpoint, gen) {
  const text = String(gen?.text ?? '').trim();
  if (!text) return null;
  if (checkpoint === 'final_decision') return { action: ACTIONS.includes(gen.action) ? gen.action : 'REVIEW', reasoning: text };
  return TEXT_CHECKPOINTS.has(checkpoint) ? text : { text };
}
