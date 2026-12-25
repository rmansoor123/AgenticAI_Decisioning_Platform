// backend/services/payments/disputes/drafter-prompt.js — the drafter's prompt and output parsing (plan P3 R3). The prompt
// holds the reason category, the template and the stored facts ({ id, kind, value, available }) only: no reason code,
// network, dispute / checkout / account id, hash or amount outside the facts. Its instructions spell out the rules the
// "no invented facts" check (representment.js checkPacket) applies to the draft exactly as to an analyst edit: the value
// phrases of the committed table (a claim citing an enum / boolean fact states a phrase of the cited value and none of
// another value), the topic words that need a cited fact of their kind (headings included), the number and date rules
// and the bounds. A dispute with agent facts gets their section, phrases and topic lines and the rule that nothing shows
// that the account holder authorised the purchase (plan K4 U1); every other prompt is unchanged.
// A draft that breaks any rule is stored as rejected with its codes and the manual packet stands.
import { templateFor, hasAgentFacts, PACKET_LIMITS } from '../../../agents/core/payment-risk/representment.js';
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

/** Added only for a dispute with agent facts (AGENT_TOPIC_RULES, in words). */
const AGENT_TOPIC_LINES = Object.freeze([
  ['"mandate" (any form)', 'mandate_signature, mandate_scope, mandate_cap or mandate_expiry'],
  ['"agent key / request / signature", "signed request", "shopping / software / AI agent"', 'agent_signature, agent_key or agent_requests'],
  ['"signature" (any form)', 'also agent_signature or mandate_signature']
]);
const AGENT_LIMIT = 'A software agent made this purchase under a mandate. State only what the mandate allowed and what was verified, never that the account holder authorized, approved, confirmed, consented to, placed or made the purchase: no fact shows that. Do not use the word "authorized" in any form.';

const quoted = (list) => list.map(p => `"${p}"`).join(' or ');
function phraseLines(phrases) {
  return Object.entries(phrases).flatMap(([kind, values]) => Object.entries(values).map(([value, list]) => `- ${kind} = ${JSON.stringify(value === 'true' ? true : value === 'false' ? false : value)}: write ${quoted(list)}`));
}

function systemPrompt(phrases, agent) {
  return [
    'You draft a chargeback representment packet that a merchant analyst will review before anything is sent to a card issuer.',
    'Use ONLY the facts provided. Every claim must cite at least one fact id from the list, for example "F1", and only facts the claim states.',
    'Never cite a fact whose "available" is false, and never state anything about it.',
    'Numbers: every number in a claim must equal the "value" of a numeric fact the claim cites (amounts as in the fact, e.g. a value of 12.5 is written $12.50 or 12.50). A date is written only as the whole YYYY-MM-DD "value" of a cited ' + (agent ? 'order_date or mandate_expiry' : 'order_date') + ' fact. Never write any other number, date, count or digit.',
    'Value wording: a claim that cites one of the facts below must contain one of the phrases listed for that fact\'s value, and no phrase listed for another value of the same kind. Never use any of these phrases without citing a fact of that kind:',
    ...phraseLines(phrases),
    'Topic words: a claim (or a heading) that uses one of these words must cite (or, for a heading, have in its section) an available fact of the named kind; otherwise do not use the word:',
    ...[...TOPIC_LINES, ...(agent ? AGENT_TOPIC_LINES : [])].map(([words, kinds]) => `- ${words}: ${kinds}`),
    ...(agent ? [AGENT_LIMIT] : []),
    'Do not include any identifier, name, e-mail address, postal address, IP address, card number or account number. Write plain ASCII text only.',
    `Answer with JSON only, no prose: {"sections":[{"heading":"...","claims":[{"text":"...","cites":["F1"]}]}]}. At most ${PACKET_LIMITS.sections} sections, ${PACKET_LIMITS.claims} claims per section, ${PACKET_LIMITS.cites} cites per claim, ${PACKET_LIMITS.text} characters per claim and ${PACKET_LIMITS.heading} per heading; headings contain no digits.`
  ].join('\n');
}

export function buildDraftPrompt({ category, facts, phrases = phrasesFor(facts) }) {
  const template = templateFor(category, facts);
  if (!template) throw Object.assign(new Error('unknown_category'), { code: 'unknown_category' });
  const user = JSON.stringify({
    task: 'representment_packet', reasonCategory: category,
    sections: template.map(s => ({ heading: s.heading, factKinds: [...s.kinds] })),
    facts: facts.map(f => ({ id: f.id, kind: f.kind, value: f.value ?? null, available: f.available === true }))
  });
  return { system: systemPrompt(phrases, hasAgentFacts(facts)), user };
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
