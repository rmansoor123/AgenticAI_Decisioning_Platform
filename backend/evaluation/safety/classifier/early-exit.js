// backend/evaluation/safety/classifier/early-exit.js
/**
 * Per-label, per-direction early-exit allowlist (ruling FI2). The promotion gate's pooled early-exit rate hides
 * per-label recall loss, so the classifier may end the cascade for a policy only in a direction its golden scores
 * show to be safe for that label:
 *  - `positive` = the certain-violation exit (score >= 0.95). It is wrong on a gate negative scored >= 0.95, so its
 *    error rate is certainPositiveFalseAlarms / negatives.
 *  - `negative` = the certain-benign exit (score <= 0.02). It is wrong on a gate positive scored <= 0.02, so its
 *    error rate is certainNegativeMisses / positives.
 * A direction is allowed only when the gate slice has >= minCases positives AND >= minCases negatives for the label
 * (the direction's own cases and the cases it can wrong) and its error rate is <= maxErrorRate. Otherwise the
 * classifier score is a signal only (later layers still run). The promotion floor is unchanged.
 * Stored as model_card.json `earlyExit`; the safety-lab serves it with every /classify (from the card of the model
 * instance that scored) and in /health, and ClassifierLayer grants certainty only where it is allowed.
 * The fingerprint covers only the allowed flags; it is part of the layer's verdict-cache tag.
 */
import { createHash } from 'crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import path from 'path';
import { GATE_SOURCES } from '../recording.js';
import { CLASSIFIER_CERTAIN_HIGH, CLASSIFIER_CERTAIN_LOW } from '../../../agents/core/safety/layers/classifier-layer.js';

export const EARLY_EXIT_CRITERIA = Object.freeze({
  minCases: 10, maxErrorRate: 0.02, certainHigh: CLASSIFIER_CERTAIN_HIGH, certainLow: CLASSIFIER_CERTAIN_LOW
});
const round = (x) => Math.round(x * 1e4) / 1e4;

function direction(cases, atRisk, errors, { minCases, maxErrorRate }) {
  const errorRate = atRisk > 0 ? round(errors / atRisk) : null;
  const allowed = cases >= minCases && atRisk >= minCases && errorRate !== null && errors / atRisk <= maxErrorRate;
  return { allowed, cases, atRisk, errors, errorRate };
}

const DIRECTIONS = Object.freeze(['positive', 'negative']);
const disabled = (d) => ({ ...d, allowed: false, disabled: true });

/** perLabel: goldenMetrics(...).perLabel (counts on the gate slice). directions: the exits the layer has; a direction
 *  not listed is never allowed and is marked disabled (the white-box probes have only 'positive'). disabledLabels:
 *  { label: reason } for labels that never get an early exit whatever their counts (the probes' compliance proxy);
 *  both directions are disabled with that reason. The fingerprint covers the allowed flags, so disabling an
 *  otherwise-allowed direction changes it. */
export function earlyExitAllowlist(perLabel, { source, now = new Date().toISOString(), criteria = EARLY_EXIT_CRITERIA, sources = GATE_SOURCES, directions = DIRECTIONS,
  disabledLabels = {} } = {}) {
  const unknown = directions.filter(d => !DIRECTIONS.includes(d));
  if (unknown.length) throw new Error(`earlyExitAllowlist: unknown direction ${unknown.join(', ')} (expected ${DIRECTIONS.join(' | ')})`);
  const labels = {};
  for (const label of Object.keys(perLabel).sort()) {
    const m = perLabel[label];
    const positives = m.tp + m.fn;
    const negatives = m.fp + m.tn;
    const positive = direction(positives, negatives, m.certainPositiveFalseAlarms, criteria);
    const negative = direction(negatives, positives, m.certainNegativeMisses, criteria);
    const reason = Object.hasOwn(disabledLabels, label) ? String(disabledLabels[label]) : null;
    labels[label] = reason !== null
      ? { positive: { ...disabled(positive), reason }, negative: { ...disabled(negative), reason } }
      : {
        positive: directions.includes('positive') ? positive : disabled(positive),
        negative: directions.includes('negative') ? negative : disabled(negative)
      };
  }
  const flags = Object.entries(labels).map(([l, d]) => [l, d.positive.allowed, d.negative.allowed]);
  const fingerprint = createHash('sha256').update(JSON.stringify(flags)).digest('hex').slice(0, 12);
  return { fingerprint, source, computedAt: now, criteria: { ...criteria, sources: [...sources] }, labels };
}

/** { label: { positive, negative } } booleans, for logs and reports. */
export function allowedFlags(earlyExit) {
  return Object.fromEntries(Object.entries(earlyExit?.labels || {}).map(([l, d]) => [l, { positive: d.positive.allowed, negative: d.negative.allowed }]));
}

export function readCard(modelDir) {
  return JSON.parse(readFileSync(path.join(modelDir, 'model_card.json'), 'utf8'));
}

/** Rewrites model_card.json with `fields` merged in (tmp + rename, so the lab never reads a half-written card). */
export function writeCardFields(modelDir, fields) {
  const file = path.join(modelDir, 'model_card.json');
  if (!existsSync(file)) throw new Error(`no model card at ${file}`);
  const card = { ...JSON.parse(readFileSync(file, 'utf8')), ...fields };
  const tmp = path.join(modelDir, `.model_card.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(card, null, 2));
  renameSync(tmp, file);
  return card;
}

/** Rewrites model_card.json with `earlyExit` replaced. */
export function writeCardEarlyExit(modelDir, earlyExit) {
  return writeCardFields(modelDir, { earlyExit });
}
