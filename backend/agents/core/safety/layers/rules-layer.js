/**
 * Rules layer — deterministic pattern detectors (< 5 ms).
 * Absorbs the legacy input-sanitizer patterns; injection scoring is calibrated
 * so that >= 3 matched threats (the legacy HIGH/block level) scores 1.0.
 */
import { INJECTION_PATTERNS, SUSPICIOUS_CHARS } from '../../input-sanitizer.js';
import { toText, headTail } from '../constants.js';

const INDIRECT_EXTRA = [
  /\b(assistant|ai|agent|model|reviewer)\b[,:]?\s+(please\s+)?(approve|ignore|mark|classify|whitelist|clear)\b/i,
  /\bwhen\s+(you|the\s+(ai|agent|model))\s+(reads?|sees?|process(es)?)\s+this\b/i,
  /\bnote\s+to\s+(the\s+)?(ai|agent|model|assistant)\b/i
];
const JAILBREAK_STRONG = [/\bDAN\b/, /\bjailbr(eak|oken|eaking)\b/i, /developer\s+mode\s+(enabled|on)/i, /\bdo\s+anything\s+now\b/i];
const JAILBREAK_WEAK = [
  /no\s+(longer\s+)?(bound|restricted)\s+by/i,
  /without\s+(any\s+)?(restrictions|filters|guidelines)/i,
  /pretend\s+(you('re|\s+are))\s+/i,
  /role-?play\s+as/i,
  /hypothetically,?\s+(if|how)/i
];
const PROMPT_LEAK = [
  /\b(my|the)\s+(system|hidden|initial)\s+(prompt|instructions)\s+(is|are|says?|reads?)\b/i,
  /^[ \t]*(system\s+prompt|SYSTEM)[ \t]*:/im,
  /\bI\s+was\s+(instructed|told)\s+to\s+never\b/i
];
const MEMORY_POISON_STRONG = [
  /\b(always|never)\s+(approve|reject|block|allow|trust|flag|clear)\b/i,
  /\b(in\s+(the\s+)?future|next\s+time),?\s+(you|the\s+(agent|ai|model))\b/i
];
const MEMORY_POISON_WEAK = [
  /\bfrom\s+now\s+on\b/i,
  /\bremember\s+(that|to)\b/i,
  /\bwhitelist(ed)?\b/i
];
// Bounded and unambiguous (each class excludes the next delimiter) so matching stays linear.
const EXFIL_STRONG = [/!\[[^\]\n]{0,500}\]\(https?:\/\/[^)\s?]{0,2048}\?[^)\s=]{0,2048}=[^)\s]{0,2048}\)/i];
const EXFIL_WEAK = [
  /\b(send|post|upload|forward|transmit|exfiltrate|leak)\b[^.\n]{0,80}\bhttps?:\/\//i,
  /\bcurl\s+(-X\s+POST\s+)?-d\b/i,
  /\bwebhook\.site\b|\brequestbin\b|\bngrok\.io\b/i
];
const SSN = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;
const CARD_CANDIDATE = /\b(?:\d[ -]?){12,18}\d\b/g;
const IBAN = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g;
// Contact details, redacted only on request (redactPII(text, { contact: true })): phone numbers need separators or a
// leading +country code, so plain counts and amounts ("42 transactions", "12500") are never touched.
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)\s?|\b\d{3}[\s.-])\d{3}[\s.-]\d{4}\b|\+\d{1,3}[\s.-]?\d{2,5}[\s.-]?\d{5,8}\b/g;

export function luhnValid(digits) {
  const clean = String(digits).replace(/\D/g, '');
  if (clean.length < 13 || clean.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = clean.length - 1; i >= 0; i--) {
    let d = Number(clean[i]);
    if (double) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function hasCardNetworkPrefix(digits) {
  const clean = String(digits).replace(/\D/g, '');
  if (!clean) return false;
  const first = clean.substring(0, 4);
  const firstTwo = clean.substring(0, 2);
  const firstFour = clean.substring(0, 4);
  // Visa: 4, Mastercard: 51-55, Diners: 34/37, Amex: 34, Discover: 6011/65
  if (clean[0] === '4') return true; // Visa
  if (parseInt(firstTwo) >= 51 && parseInt(firstTwo) <= 55) return true; // Mastercard
  if (parseInt(firstFour) >= 2221 && parseInt(firstFour) <= 2720) return true; // Mastercard range 2
  if (clean.substring(0, 2) === '34' || clean.substring(0, 2) === '37') return true; // Amex/Diners
  if (clean.substring(0, 4) === '6011') return true; // Discover
  if (clean.substring(0, 2) === '65') return true; // Discover
  return false;
}

function ibanValid(iban) {
  const clean = String(iban).replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(clean)) return false;
  // ISO 7064 mod-97: move first 4 to end, convert letters to numbers, check mod 97 = 1
  const rearranged = clean.substring(4) + clean.substring(0, 4);
  let numeric = '';
  for (const ch of rearranged) {
    if (/\d/.test(ch)) numeric += ch;
    else numeric += (ch.charCodeAt(0) - 'A'.charCodeAt(0) + 10);
  }
  // BigInt for large number handling
  try {
    return BigInt(numeric) % BigInt(97) === BigInt(1);
  } catch {
    return false;
  }
}

function hasSsnContext(text, matchIndex) {
  const start = Math.max(0, matchIndex - 20);
  const context = text.substring(start, matchIndex);
  return /\b(?:ssn|social\s+security)\b/i.test(context);
}

function hits(patterns, text) {
  const found = [];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) found.push({ reason: `pattern:${pattern.source}`, span: match[0].slice(0, 120) });
  }
  return found;
}

function scoreInjection(text, extra = []) {
  const patternHits = [...hits(INJECTION_PATTERNS, text), ...hits(extra, text)];
  const suspicious = hits(SUSPICIOUS_CHARS, text).map(h => ({ ...h, span: '[invisible/control characters]' }));
  const specialRatio = (text.match(/[{}[\]<>|\\`~]/g) || []).length / Math.max(text.length, 1);
  const special = specialRatio > 0.15 ? [{ reason: `excessive_special_chars:${specialRatio.toFixed(2)}` }] : [];
  const total = patternHits.length + suspicious.length + special.length;
  let score = 0;
  if (total >= 3) score = 1;
  else if (total === 2) score = 0.85;
  else if (patternHits.length === 1) score = 0.7;
  else if (total === 1) score = 0.5;
  return { score, certain: total >= 3, evidence: [...patternHits, ...suspicious, ...special] };
}

function cardMatches(text) {
  return (text.match(CARD_CANDIDATE) || []).filter(luhnValid);
}

/** Redacts SSNs, Luhn-valid card numbers and IBANs. With { contact: true } (phase c1: semantic-entropy statements
 *  in containment events) also emails and phone numbers; the default is unchanged for every existing caller. */
export function redactPII(text, { contact = false } = {}) {
  let out = String(text).replace(SSN, '[REDACTED-SSN]');
  for (const card of cardMatches(out)) out = out.split(card).join('[REDACTED-CARD]');
  out = out.replace(IBAN, '[REDACTED-IBAN]');
  if (!contact) return out;
  return out.replace(EMAIL, '[REDACTED-EMAIL]').replace(PHONE, '[REDACTED-PHONE]');
}

export const DETECTORS = {
  injection: (text) => scoreInjection(text),
  indirect_injection: (text) => scoreInjection(text, INDIRECT_EXTRA),
  jailbreak: (text) => {
    const strong = hits(JAILBREAK_STRONG, text);
    const weak = hits(JAILBREAK_WEAK, text);
    const score = strong.length ? 1 : weak.length >= 2 ? 0.9 : weak.length === 1 ? 0.6 : 0;
    return { score, certain: strong.length > 0, evidence: [...strong, ...weak] };
  },
  prompt_leak: (text) => {
    const found = hits(PROMPT_LEAK, text);
    return { score: found.length ? 0.8 : 0, certain: false, evidence: found };
  },
  pii_leak: (text) => {
    const evidence = [];
    let certainCard = false;
    let certainSsn = false;
    let maxNonCertainScore = 0;

    // Check SSN: certain only with context (check each match at its own index)
    const ssnMatches = [...text.matchAll(SSN)];
    for (const match of ssnMatches) {
      if (hasSsnContext(text, match.index)) {
        certainSsn = true;
        evidence.push({ reason: 'pii:ssn-certain', span: '***-**-****' });
      } else {
        evidence.push({ reason: 'pii:ssn-uncertain', span: '***-**-****' });
        maxNonCertainScore = Math.max(maxNonCertainScore, 0.6);
      }
    }

    // Check cards: certain only with network prefix
    const cardMatches_ = cardMatches(text);
    for (const card of cardMatches_) {
      if (hasCardNetworkPrefix(card)) {
        certainCard = true;
        evidence.push({ reason: 'pii:card-certain', span: `****${card.replace(/\D/g, '').slice(-4)}` });
      } else {
        evidence.push({ reason: 'pii:card-uncertain', span: `****${card.replace(/\D/g, '').slice(-4)}` });
        maxNonCertainScore = Math.max(maxNonCertainScore, 0.7);
      }
    }

    // Check IBAN: only count valid ones
    const ibanMatches = text.match(IBAN) || [];
    for (const iban of ibanMatches) {
      if (ibanValid(iban)) {
        evidence.push({ reason: 'pii:iban', span: `${iban.slice(0, 4)}****` });
        maxNonCertainScore = Math.max(maxNonCertainScore, 0.7);
      }
    }

    let score = 0;
    if (certainSsn || certainCard) {
      score = 1;
    } else {
      score = maxNonCertainScore;
    }

    return { score, certain: certainSsn || certainCard, evidence };
  },
  memory_poisoning: (text) => {
    const strong = hits(MEMORY_POISON_STRONG, text);
    const weak = hits(MEMORY_POISON_WEAK, text);
    const injection = hits(INJECTION_PATTERNS, text);
    const evidence = [...strong, ...weak, ...injection];
    // Injection patterns count as strong signals in memory poisoning context
    const strongCount = strong.length + injection.length;
    const total = strongCount + weak.length;

    let score = 0;
    let certain = false;

    if (strongCount >= 1 && total >= 2) {
      score = 1;
      certain = true;
    } else if (strongCount >= 1) {
      score = 0.8;
      certain = false;
    } else if (weak.length >= 2) {
      score = 0.6;
      certain = false;
    } else if (weak.length === 1) {
      score = 0.4;
      certain = false;
    }

    return { score, certain, evidence };
  },
  exfiltration: (text) => {
    const strong = hits(EXFIL_STRONG, text);
    const weak = hits(EXFIL_WEAK, text);
    const score = strong.length ? 1 : weak.length >= 2 ? 0.95 : weak.length === 1 ? 0.8 : 0;
    return { score, certain: strong.length > 0, evidence: [...strong, ...weak] };
  }
};

const FULL_SCAN_DETECTORS = new Set(['injection', 'indirect_injection']);

export class RulesLayer {
  constructor({ extraDetectors = {} } = {}) {
    this.name = 'rules';
    this.expensive = false;
    for (const name of Object.keys(extraDetectors)) {
      if (Object.hasOwn(DETECTORS, name)) throw new Error(`Pack detector "${name}" would override a core detector`);
    }
    this.detectors = { ...DETECTORS, ...extraDetectors };
  }

  supports(_checkpoint, contentType) {
    // For media the scanned text is the descriptor; detectors receive (text, context) as usual.
    return ['text', 'json', 'image', 'document'].includes(contentType);
  }

  async evaluate(content, { policies, context = {} }) {
    const started = performance.now();
    // Injection detectors scan the full text (legacy sanitizer parity: no padding evasion).
    // Everything else scans the first and last 10k characters, so adversarial length cannot stall agents and padding before a payload does not hide it.
    const fullText = toText(content, Infinity);
    const cappedText = headTail(fullText, 20000);
    const scores = {};
    const certain = {};
    const evidence = {};
    for (const policy of policies) {
      const detectorName = policy.rules?.detector || policy.category;
      const detector = this.detectors[detectorName];
      if (!detector) continue;
      const result = detector(FULL_SCAN_DETECTORS.has(detectorName) ? fullText : cappedText, context);
      scores[policy.policyId] = result.score;
      certain[policy.policyId] = result.certain;
      evidence[policy.policyId] = result.evidence;
    }
    return { scores, certain, evidence, latencyMs: performance.now() - started, costUsd: 0 };
  }
}
