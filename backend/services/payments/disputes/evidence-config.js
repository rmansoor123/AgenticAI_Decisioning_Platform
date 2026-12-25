// backend/services/payments/disputes/evidence-config.js — the committed evidence weights and value phrases (plan P3 Task 7;
// fix round 1 ruling I3), both validated at load: a bad file stops the module, never a silently weaker check.
import { readFileSync } from 'fs';
import { validateEvidenceWeights, validateValuePhrases, hasAgentFacts, AGENT_VALUE_PHRASE_KINDS } from '../../../agents/core/payment-risk/representment.js';

const RAW = JSON.parse(readFileSync(new URL('../config/dispute-evidence-v1.json', import.meta.url), 'utf8'));
const AGENT = JSON.parse(readFileSync(new URL('../config/dispute-agent-evidence-v1.json', import.meta.url), 'utf8'));
const CFG = validateEvidenceWeights(RAW);
export const EVIDENCE_WEIGHTS_VERSION = CFG.version;
export const EVIDENCE_WEIGHTS = CFG.weights;
/** The phrases of the 13 ordinary facts. checkPacket / manualPacket need a table (they fail closed without it): pass phrasesFor(facts). */
export const EVIDENCE_PHRASES = validateValuePhrases(RAW.phrases);
const WITH_AGENT = Object.freeze({ ...EVIDENCE_PHRASES, ...validateValuePhrases(AGENT.phrases, AGENT_VALUE_PHRASE_KINDS) });
/** The phrase table of a dispute's facts: the agent phrases join only when it has agent facts. */
export const phrasesFor = (facts) => (hasAgentFacts(facts) ? WITH_AGENT : EVIDENCE_PHRASES);
