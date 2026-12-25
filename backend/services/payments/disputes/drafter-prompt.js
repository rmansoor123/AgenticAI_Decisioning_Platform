// backend/services/payments/disputes/drafter-prompt.js — the drafter's prompt and output parsing (plan P3 R3). The prompt
// holds the reason category, the template and the stored facts ({ id, kind, value, available }) only: no reason code,
// network, dispute / checkout / account id, hash or amount outside the facts. Its instructions spell out the rules the
// "no invented facts" check (representment.js checkPacket) applies to the draft exactly as to an analyst edit: the value
// phrases of the committed table (a claim citing an enum / boolean fact states a phrase of the cited value and none of
// another value), the topic words that need a cited fact of their kind (headings included), the number and date rules
// and the bounds. A draft that breaks any rule is stored as rejected with its codes and the manual packet stands.
// A dispute with agent facts has its own instructions (plan K4 ruling U21): the model selects and orders approved sentences,
// which the prompt lists by fact. Every other prompt is unchanged.
import { templateFor, hasAgentFacts, approvedSentences, isAdverse, PACKET_LIMITS } from '../../../agents/core/payment-risk/representment.js';
import { phrasesFor } from './evidence-config.js';

export const DRAFTER_VERSION = 'pay-representment-drafter-v1';

/** Topic words (the check's TOPIC_RULES, in words) and the fact kinds one of which the same claim must cite. */
const TOPIC_LINES = Object.freeze([
  ['"3-D Secure", "authentication" (any form)', 'three_ds'],
  ['"CVV", "CVC", "security code"', 'cvv_result'],
  ['"AVS", "billing address", "billing country", "address verification", "zip", "postal", "postcode"', 'avs_country'],
  ['"deliver", "ship" (except "shipping address"), "track", "carrier", "signature", "receipt" (any form)', 'delivery'],
  ['"refund" (any form)', 'refund_processed'],
  ['"liability" (any form)', 'liability_shift'],
  ['"device" (any form)', 'device_continuity'],
  ['"shipping address"', 'shipping_continuity'],
  ['"prior / previous / earlier ... order(s)"', 'prior_undisputed, device_continuity or shipping_continuity'],
  ['"dispute", "undisputed", "chargeback" (any form)', 'prior_undisputed']
]);

const AGENT_SYSTEM_PROMPT = [
  'You draft a chargeback representment packet that a merchant analyst will review before anything is sent to a card issuer.',
  'A software agent made this purchase under a mandate. The facts show what was verified and what the mandate allowed. They do not show what the account holder knew, wanted or approved, and nothing may suggest that they do.',
  'You select and order; you do not write. The text of every claim must be copied exactly from the "sentences" of one fact, and the claim must cite exactly one fact id: the id of that fact. A fact without sentences cannot be used.',
  'Every heading must be copied exactly from "sections", and only facts of the "factKinds" of that section may stand under it. Use a heading only when it has at least one claim.',
  'Put the facts that help the merchant most first. A packet that states any fact about the agent, its key, the mandate or the charged account must also state every fact marked "adverse", or it is refused.',
  `Answer with JSON only, no prose: {"sections":[{"heading":"...","claims":[{"text":"...","cites":["F1"]}]}]}. At most ${PACKET_LIMITS.sections} sections and ${PACKET_LIMITS.claims} claims per section.`
].join('\n');

const quoted = (list) => list.map(p => `"${p}"`).join(' or ');
function phraseLines(phrases) {
  return Object.entries(phrases).flatMap(([kind, values]) => Object.entries(values).map(([value, list]) => `- ${kind} = ${JSON.stringify(value === 'true' ? true : value === 'false' ? false : value)}: write ${quoted(list)}`));
}

function systemPrompt(phrases) {
  return [
    'You draft a chargeback representment packet that a merchant analyst will review before anything is sent to a card issuer.',
    'Use ONLY the facts provided. Every claim must cite at least one fact id from the list, for example "F1", and only facts the claim states.',
    'Never cite a fact whose "available" is false, and never state anything about it.',
    'Numbers: every number in a claim must equal the "value" of a numeric fact the claim cites (amounts as in the fact, e.g. a value of 12.5 is written $12.50 or 12.50). A date is written only as the whole YYYY-MM-DD "value" of a cited order_date fact. Never write any other number, date, count or digit.',
    'Value wording: a claim that cites one of the facts below must contain one of the phrases listed for that fact\'s value, and no phrase listed for another value of the same kind. Never use any of these phrases without citing a fact of that kind:',
    ...phraseLines(phrases),
    'Topic words: a claim (or a heading) that uses one of these words must cite (or, for a heading, have in its section) an available fact of the named kind; otherwise do not use the word:',
    ...TOPIC_LINES.map(([words, kinds]) => `- ${words}: ${kinds}`),
    'Do not include any identifier, name, e-mail address, postal address, IP address, card number or account number. Write plain ASCII text only.',
    `Answer with JSON only, no prose: {"sections":[{"heading":"...","claims":[{"text":"...","cites":["F1"]}]}]}. At most ${PACKET_LIMITS.sections} sections, ${PACKET_LIMITS.claims} claims per section, ${PACKET_LIMITS.cites} cites per claim, ${PACKET_LIMITS.text} characters per claim and ${PACKET_LIMITS.heading} per heading; headings contain no digits.`
  ].join('\n');
}

export function buildDraftPrompt({ category, facts, phrases = phrasesFor(facts) }) {
  const template = templateFor(category, facts);
  if (!template) throw Object.assign(new Error('unknown_category'), { code: 'unknown_category' });
  const agent = hasAgentFacts(facts);
  const user = JSON.stringify({
    task: 'representment_packet', reasonCategory: category,
    sections: template.map(s => ({ heading: s.heading, factKinds: [...s.kinds] })),
    facts: facts.map(f => ({ id: f.id, kind: f.kind, value: f.value ?? null, available: f.available === true, ...(agent ? { sentences: approvedSentences(f, phrases), ...(isAdverse(f) ? { adverse: true } : {}) } : {}) }))
  });
  return { system: agent ? AGENT_SYSTEM_PROMPT : systemPrompt(phrases), user };
}

export function parseDraftOutput(content) {
  const text = String(content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const packet = JSON.parse(text);
    return packet && typeof packet === 'object' && !Array.isArray(packet) ? { ok: true, packet } : { ok: false, code: 'invalid_json' };
  } catch {
    return { ok: false, code: 'invalid_json' };
  }
}
