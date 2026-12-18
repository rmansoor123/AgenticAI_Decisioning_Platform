// backend/services/payments/disputes/evidence-config.js — the committed evidence weights and value phrases (plan P3 Task 7;
// fix round 1 ruling I3), both validated at load: a bad file stops the module, never a silently weaker check.
import { readFileSync } from 'fs';
import { validateEvidenceWeights, validateValuePhrases } from '../../../agents/core/payment-risk/representment.js';

const RAW = JSON.parse(readFileSync(new URL('../config/dispute-evidence-v1.json', import.meta.url), 'utf8'));
const CFG = validateEvidenceWeights(RAW);
export const EVIDENCE_WEIGHTS_VERSION = CFG.version;
export const EVIDENCE_WEIGHTS = CFG.weights;
/** Pass as `{ phrases: EVIDENCE_PHRASES }` to checkPacket / manualPacket (required: the check fails closed without it). */
export const EVIDENCE_PHRASES = validateValuePhrases(RAW.phrases);
