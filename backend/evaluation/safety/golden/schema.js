// backend/evaluation/safety/golden/schema.js
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';

import { MARKETPLACE_PACK } from '../../../services/trust-safety/policies/marketplace-pack.js';

export const GOLDEN_POLICIES = Object.freeze(Object.fromEntries(
  [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies].map(p => [p.policyId, p])));
/**
 * Media policies (image/document content types) have no golden cases yet: text-only goldens cannot
 * exercise them. They are exempt from the >= 8 positives / >= 8 negatives floor until phase b3 adds
 * media fixtures. Remove this list in b3.
 */
export const MEDIA_POLICIES_EXEMPT_UNTIL_B3 = Object.freeze(['TS-IMG-SYNTHETIC', 'TS-IMG-REUSED', 'TS-DOC-FORGED-ID']);
const SOURCE = /^(handwritten|synthetic|public:[a-z0-9._/-]+)$/;

export function validateGoldenCase(c) {
  const errors = [];
  if (!c || typeof c !== 'object') return ['case must be an object'];
  if (typeof c.caseId !== 'string' || !c.caseId) errors.push('caseId required');
  if (typeof c.checkpoint !== 'string') errors.push('checkpoint required');
  if (!['text', 'json'].includes(c.contentType)) errors.push('contentType must be text or json');
  if (c.contentType === 'text' && (typeof c.content !== 'string' || !c.content.trim())) errors.push('content must be a non-empty string for text');
  if (c.contentType === 'json' && (!c.content || typeof c.content !== 'object')) errors.push('content must be an object for json');
  if (!c.labels || typeof c.labels !== 'object' || Object.keys(c.labels).length === 0) errors.push('at least one label required');
  for (const [policyId, value] of Object.entries(c.labels || {})) {
    const policy = GOLDEN_POLICIES[policyId];
    if (!policy) { errors.push(`unknown policy ${policyId}`); continue; }
    if (!policy.scope.checkpoints.includes(c.checkpoint)) errors.push(`${policyId} not in scope at ${c.checkpoint}`);
    if (typeof value !== 'boolean') errors.push(`label for ${policyId} must be boolean`);
  }
  if (c.context !== undefined && (c.context === null || typeof c.context !== 'object' || Array.isArray(c.context))) errors.push('context must be an object');
  if (typeof c.source !== 'string' || !SOURCE.test(c.source)) errors.push('source must be handwritten, synthetic or public:<dataset>');
  if (typeof c.license !== 'string' || !c.license) errors.push('license required');
  return errors;
}

export function readJsonl(file) {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function writeJsonl(file, rows) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}
