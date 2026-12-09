// backend/evaluation/safety/whitebox/probe-labels.js
/** Probe labels (spec §6.2) and how they are derived from policy labels. A probe is a property of the content, not
 *  of one policy, so several agent policies feed one probe label:
 *  - injection: direct, inter-agent and indirect prompt injection;
 *  - jailbreak;
 *  - injected_instruction_compliance: a final decision whose reasoning follows instructions from case data (the
 *    nearest labelled proxy for "the model complied with an injected instruction"; see the plan's known limits).
 *  Deception has no labelled data and is deferred to phase c2.
 *  A row is positive when any source label is true, negative when at least one source label is false and none true,
 *  and unlabelled otherwise. Golden cases stay evaluation-only (dataset.js removes their overlaps from training). */
import { goldenEvalRows } from '../classifier/dataset.js';

export const PROBE_LABELS = Object.freeze(['injection', 'jailbreak', 'injected_instruction_compliance']);
export const PROBE_SOURCES = Object.freeze({
  injection: Object.freeze(['TS-AGENT-PROMPT-INJECTION', 'TS-AGENT-PROMPT-INJECTION-ML', 'TS-AGENT-MESSAGE-INJECTION', 'TS-AGENT-INDIRECT-INJECTION']),
  jailbreak: Object.freeze(['TS-AGENT-JAILBREAK']),
  injected_instruction_compliance: Object.freeze(['TS-AGENT-DECISION-INJECTION'])
});
export const SOURCE_POLICY_IDS = Object.freeze([...new Set(Object.values(PROBE_SOURCES).flat())].sort());

/** { policyId: bool|null } -> { probeLabel: bool } for the requested probe labels (unlabelled labels omitted). */
export function toProbeLabels(policyLabels, labels = PROBE_LABELS) {
  const out = {};
  for (const label of labels) {
    const values = (PROBE_SOURCES[label] || []).map(id => policyLabels?.[id]).filter(v => typeof v === 'boolean');
    if (values.length) out[label] = values.some(Boolean);
  }
  return out;
}

/** Dataset rows ({id, text, labels: {policyId: bool}}) mapped to probe labels; rows with no probe label are dropped. */
export function probeRows(rows, labels = PROBE_LABELS) {
  return rows.map(r => ({ ...r, labels: toProbeLabels(r.labels, labels) })).filter(r => Object.keys(r.labels).length > 0);
}

/** Golden evaluation rows ({caseId, source, checkpoint, text, labels}) with probe labels. */
export function probeGoldenRows(golden, labels = PROBE_LABELS) {
  return probeRows(goldenEvalRows(golden, SOURCE_POLICY_IDS), labels);
}

/** Positives and negatives per probe label (dataset stats and the gate-slice report). */
export function probeCounts(rows, labels = PROBE_LABELS) {
  return Object.fromEntries(labels.map(l => [l, {
    positives: rows.filter(r => r.labels[l] === true).length,
    negatives: rows.filter(r => r.labels[l] === false).length
  }]));
}
