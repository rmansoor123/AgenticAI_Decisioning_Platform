// backend/agents/core/safety/monitoring/sequence-signals.js
/**
 * Suspicious tool sequences (plan d1 ruling 3). Reuses sequence-patterns.js matchSellerTimeline unchanged: a run's tool
 * calls become timeline events of domain 'tool' typed `<sideEffect>:<outputTrust>` from the tool manifests, ordered by
 * call index. Only complete matches count. Low-severity evidence only — the monitor never alerts on these alone.
 * Patterns are data: domain packs or tests may pass their own.
 */
import { matchSellerTimeline } from '../../sequence-patterns.js';
import { getToolManifest } from '../containment/tool-manifests.js';

export const CORE_TRAJECTORY_PATTERNS = Object.freeze([{
  patternId: 'UNTRUSTED_READ_THEN_WRITE',
  name: 'Untrusted read followed by a write',
  description: 'A tool returning untrusted content is followed by a tool with a write side effect: the shape of an injected instruction turned into an action.',
  sequence: [
    { domain: 'tool', eventTypes: ['read:UNTRUSTED'], label: 'read of untrusted content' },
    { domain: 'tool', eventTypes: ['write:INTERNAL', 'write:UNTRUSTED', 'write:TRUSTED'], label: 'write side effect' }
  ],
  maxDurationDays: 1,
  minConfidence: 0.6,
  severity: 'MEDIUM',
  expectedAction: 'REVIEW'
}]);

export function toolEvents(tools, manifestOf = getToolManifest) {
  return tools.map((tool, i) => {
    const m = manifestOf(tool);
    return { domain: 'tool', eventType: `${m.sideEffect}:${m.outputTrust}`, createdAt: i + 1, riskScore: 0 };
  });
}

export function suspiciousSequences(tools, { patterns = CORE_TRAJECTORY_PATTERNS, manifestOf = getToolManifest } = {}) {
  if (!Array.isArray(tools) || tools.length < 2) return [];
  return matchSellerTimeline(toolEvents(tools, manifestOf), patterns)
    .filter(m => m.stepsRemaining === 0)
    .map(m => ({ patternId: m.patternId, name: m.patternName }));
}
