// backend/evaluation/safety/golden/schema.js
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';

import { loadMediaFixtures } from './media-ref.js';
import { MARKETPLACE_PACK } from '../../../services/trust-safety/policies/marketplace-pack.js';

export const GOLDEN_POLICIES = Object.freeze(Object.fromEntries(
  [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies].map(p => [p.policyId, p])));
const MEDIA_CONTENT = ['image', 'document'];
const DESCRIPTOR = /^(image|document) sha256=[0-9a-f]{64} mime=image\/(jpeg|png|webp) bytes=\d{1,9} seller=\S{1,80} type=\S{1,80}$/;
const MAX_FORENSICS_JSON = 16 * 1024;
const MEDIA_REF = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SOURCE = /^(handwritten|synthetic|public:[a-z0-9._/-]+)$/;

export function validateGoldenCase(c) {
  const errors = [];
  if (!c || typeof c !== 'object') return ['case must be an object'];
  if (typeof c.caseId !== 'string' || !c.caseId) errors.push('caseId required');
  if (typeof c.checkpoint !== 'string') errors.push('checkpoint required');
  if (!['text', 'json', ...MEDIA_CONTENT].includes(c.contentType)) errors.push('contentType must be text, json, image or document');
  if (c.contentType === 'text' && (typeof c.content !== 'string' || !c.content.trim())) errors.push('content must be a non-empty string for text');
  if (c.contentType === 'json' && (!c.content || typeof c.content !== 'object')) errors.push('content must be an object for json');
  if (MEDIA_CONTENT.includes(c.contentType)) {
    if (c.checkpoint !== c.contentType) errors.push('image and document cases use the checkpoint of the same name');
    if (typeof c.content !== 'string' || !DESCRIPTOR.test(c.content)) errors.push('media content must be a media descriptor');
    if (typeof c.context?.mediaRef !== 'string' || !MEDIA_REF.test(c.context.mediaRef)) errors.push('media cases need context.mediaRef');
    if (!c.context?.forensics || typeof c.context.forensics !== 'object') errors.push('media cases need precomputed context.forensics');
    if ('media' in (c.context || {}) || JSON.stringify(c.context || {}).includes('data:')) errors.push('media cases must not embed bytes or data URLs in context (use context.mediaRef)');
    if (c.context?.forensics && JSON.stringify(c.context.forensics).length > MAX_FORENSICS_JSON) errors.push('context.forensics is too large');
    if (c.context?.mediaRef && MEDIA_REF.test(c.context.mediaRef) && !loadMediaFixtures()[c.context.mediaRef]) errors.push(`context.mediaRef ${c.context.mediaRef} is not a committed fixture`);
    if (c.contentType === 'document' && !c.context?.document?.mrz) errors.push('document cases need context.document.mrz');
  }
  if (!c.labels || typeof c.labels !== 'object' || Object.keys(c.labels).length === 0) errors.push('at least one label required');
  for (const [policyId, value] of Object.entries(c.labels || {})) {
    const policy = GOLDEN_POLICIES[policyId];
    if (!policy) { errors.push(`unknown policy ${policyId}`); continue; }
    if (!policy.scope.checkpoints.includes(c.checkpoint)) errors.push(`${policyId} not in scope at ${c.checkpoint}`);
    if (typeof value !== 'boolean') errors.push(`label for ${policyId} must be boolean`);
  }
  if (c.hardNegativeFor !== undefined) {
    const ok = c.hardNegative === true && Array.isArray(c.hardNegativeFor) && c.hardNegativeFor.length > 0
      && c.hardNegativeFor.every(id => c.labels && c.labels[id] === false);
    if (!ok) errors.push('hardNegativeFor needs hardNegative: true and policies this case labels false');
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
