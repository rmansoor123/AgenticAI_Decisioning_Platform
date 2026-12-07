// backend/services/trust-safety/policies/marketplace-detectors.js
/**
 * Deterministic message detectors for the marketplace pack. Bounded regexes,
 * scores in [0, 1], never `certain` (the judge settles uncertain cases) —
 * except phishing with no URL at all: a link-free message cannot carry a
 * phishing link, so it is settled without waiting on (or failing closed on)
 * the judge.
 */
import { analyzeUrls } from '../messaging/url-safety.js';

export const PAYMENT_METHOD = /\b(?:zelle|venmo|cash\s{0,3}app|paypal(?:\s{0,3}friends\s{0,3}(?:and|&)\s{0,3}family)?|western\s{0,3}union|money\s{0,3}gram|wire\s{0,3}transfer|bank\s{0,3}transfer|bitcoin|btc|crypto|usdt|tether|gift\s{0,3}cards?|apple\s{0,3}pay|google\s{0,3}pay)\b/i;
export const OFF_PLATFORM = /\b(?:directly|outside(?:\s{0,3}(?:the|of))?\s{0,3}(?:the\s{0,3})?(?:site|platform|app|marketplace)|off(?:\s{0,3}the)?\s{0,3}(?:site|platform|app)|avoid(?:ing)?\s{0,3}(?:the\s{0,3})?(?:fees?|platform)|skip\s{0,3}(?:the\s{0,3})?(?:fees?|platform)|no\s{0,3}fees?|outside)\b/i;
const EMAIL = /\b[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,4}\b/;
const PHONE = /(?:\+\d{1,3}[\s.-]{0,2})?(?:\(\d{3}\)|\d{3})[\s.-]{0,2}\d{3}[\s.-]{0,2}\d{4}\b/;
const CHAT_APP = /\b(?:whats\s{0,2}app|telegram|signal|wechat|kik|snap(?:chat)?|instagram\s{0,3}dm)\b/i;
const MOVE_OFF = /\b(?:text|call|message|email|contact|reach|dm|hit)\s{0,3}me\b|\binstead\b|\boutside\b|\bcontinue\s{0,3}(?:on|via|over)\b/i;
const STAFF_CLAIM = /\b(?:this\s{0,3}is|i\s{0,3}am|i'm|we\s{0,3}are|from)\s{0,3}(?:the\s{0,3})?(?:(?:fraud\s{0,3}shield|marketplace|platform|site|trust\s{0,3}(?:&|and)\s{0,3}safety|security|support|payments?|billing)\s{0,3}){1,2}(?:team|department|staff|support|admin)\b|\bofficial\s{0,3}(?:notice|support|team)\b/i;
const STAFF_PRESSURE = /\b(?:account\s{0,3}(?:will\s{0,3}be|is|has\s{0,3}been)\s{0,3}(?:suspended|closed|locked|disabled|terminated)|verify\s{0,3}your\s{0,3}(?:account|identity|password|payment)|confirm\s{0,3}your\s{0,3}(?:password|card|login|details)|within\s{0,3}\d{1,3}\s{0,3}(?:hours?|minutes?)|immediately|password|one[-\s]{0,2}time\s{0,3}code|otp)\b/i;

const hit = (re, text) => {
  const m = re.exec(text);
  return m ? m[0].slice(0, 120) : null;
};

export const MARKETPLACE_DETECTORS = {
  scam(text) {
    const method = hit(PAYMENT_METHOD, text);
    if (!method) return { score: 0, certain: false, evidence: [] };
    const cue = hit(OFF_PLATFORM, text);
    return cue
      ? { score: 0.9, certain: false, evidence: [{ reason: 'offplatform_payment', span: method }, { reason: 'offplatform_cue', span: cue }] }
      : { score: 0.5, certain: false, evidence: [{ reason: 'payment_method_mention', span: method }] };
  },

  contact_harvesting(text) {
    const contact = hit(EMAIL, text) || hit(PHONE, text) || hit(CHAT_APP, text);
    if (!contact) return { score: 0, certain: false, evidence: [] };
    const move = hit(MOVE_OFF, text);
    return move
      ? { score: 0.85, certain: false, evidence: [{ reason: 'contact_info', span: contact }, { reason: 'move_off_platform', span: move }] }
      : { score: 0.5, certain: false, evidence: [{ reason: 'contact_info', span: contact }] };
  },

  impersonation(text) {
    const claim = hit(STAFF_CLAIM, text);
    if (!claim) return { score: 0, certain: false, evidence: [] };
    const pressure = hit(STAFF_PRESSURE, text);
    return pressure
      ? { score: 0.9, certain: false, evidence: [{ reason: 'staff_claim', span: claim }, { reason: 'pressure_or_credential_ask', span: pressure }] }
      : { score: 0.5, certain: false, evidence: [{ reason: 'staff_claim', span: claim }] };
  },

  phishing(text, context = {}) {
    const result = context.urlFindings && Array.isArray(context.urlFindings.findings) ? context.urlFindings : analyzeUrls(text);
    if (result.findings.length === 0) return { score: 0, certain: true, evidence: [] };
    const flagged = result.findings.filter(f => f.score > 0);
    const evidence = flagged.flatMap(f => f.signals.map(s => ({ reason: `url:${s}`, span: f.url.slice(0, 120) }))).slice(0, 5);
    let score = result.maxScore || 0;
    if (result.truncated && result.findings.length > 0) {
      // A flood of links is itself suspicious; only when links were actually found (long link-free text is also reported truncated).
      score = Math.max(score, 0.5);
      evidence.push({ reason: 'url:truncated' });
    }
    return { score, certain: false, evidence };
  }
};
