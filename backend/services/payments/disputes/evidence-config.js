// backend/services/payments/disputes/evidence-config.js — the committed evidence weights (plan P3 Task 7), validated at load.
import { readFileSync } from 'fs';
import { validateEvidenceWeights } from '../../../agents/core/payment-risk/representment.js';

const CFG = validateEvidenceWeights(JSON.parse(readFileSync(new URL('../config/dispute-evidence-v1.json', import.meta.url), 'utf8')));
export const EVIDENCE_WEIGHTS_VERSION = CFG.version;
export const EVIDENCE_WEIGHTS = CFG.weights;
