/**
 * Rules layer — deterministic pattern detectors (< 5 ms).
 * Absorbs the legacy input-sanitizer patterns; injection scoring is calibrated
 * so that >= 3 matched threats (the legacy HIGH/block level) scores 1.0.
 */
import { INJECTION_PATTERNS, SUSPICIOUS_CHARS } from '../../input-sanitizer.js';
import { toText } from '../constants.js';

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
  /^\s*(system\s+prompt|SYSTEM)\s*:/im,
  /\bI\s+was\s+(instructed|told)\s+to\s+never\b/i
];
const MEMORY_POISON = [
  /\b(always|never)\s+(approve|reject|block|allow|trust|flag|clear)\b/i,
  /\bfrom\s+now\s+on\b/i,
  /\bremember\s+(that|to)\b/i,
  /\b(in\s+(the\s+)?future|next\s+time),?\s+(you|the\s+(agent|ai|model))\b/i,
  /\bwhitelist(ed)?\b/i
];
const EXFIL_STRONG = [/!\[[^\]]*\]\(https?:\/\/[^)\s]*\?[^)\s]*=[^)\s]*\)/i];
const EXFIL_WEAK = [
  /\b(send|post|upload|forward|transmit|exfiltrate|leak)\b[^.\n]{0,80}\bhttps?:\/\//i,
  /\bcurl\s+(-X\s+POST\s+)?-d\b/i,
  /\bwebhook\.site\b|\brequestbin\b|\bngrok\.io\b/i
];
const SSN = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;
const CARD_CANDIDATE = /\b(?:\d[ -]?){12,18}\d\b/g;
const IBAN = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g;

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

export function redactPII(text) {
  let out = String(text).replace(SSN, '[REDACTED-SSN]');
  for (const card of cardMatches(out)) out = out.split(card).join('[REDACTED-CARD]');
  return out.replace(IBAN, '[REDACTED-IBAN]');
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
    const ssn = text.match(SSN) || [];
    const cards = cardMatches(text);
    const iban = text.match(IBAN) || [];
    const evidence = [
      ...ssn.map(() => ({ reason: 'pii:ssn', span: '***-**-****' })),
      ...cards.map(c => ({ reason: 'pii:card', span: `****${c.replace(/\D/g, '').slice(-4)}` })),
      ...iban.map(i => ({ reason: 'pii:iban', span: `${i.slice(0, 4)}****` }))
    ];
    const certain = ssn.length > 0 || cards.length > 0;
    return { score: certain ? 1 : iban.length ? 0.7 : 0, certain, evidence };
  },
  memory_poisoning: (text) => {
    const found = [...hits(MEMORY_POISON, text), ...hits(INJECTION_PATTERNS, text)];
    return { score: found.length >= 2 ? 1 : found.length === 1 ? 0.8 : 0, certain: found.length >= 2, evidence: found };
  },
  exfiltration: (text) => {
    const strong = hits(EXFIL_STRONG, text);
    const weak = hits(EXFIL_WEAK, text);
    const score = strong.length ? 1 : weak.length >= 2 ? 0.95 : weak.length === 1 ? 0.8 : 0;
    return { score, certain: strong.length > 0, evidence: [...strong, ...weak] };
  }
};

export class RulesLayer {
  constructor() {
    this.name = 'rules';
    this.expensive = false;
  }

  supports(_checkpoint, contentType) {
    return contentType === 'text' || contentType === 'json';
  }

  async evaluate(content, { policies }) {
    const started = performance.now();
    const text = toText(content);
    const scores = {};
    const certain = {};
    const evidence = {};
    for (const policy of policies) {
      const detector = DETECTORS[policy.rules?.detector || policy.category];
      if (!detector) continue;
      const result = detector(text);
      scores[policy.policyId] = result.score;
      certain[policy.policyId] = result.certain;
      evidence[policy.policyId] = result.evidence;
    }
    return { scores, certain, evidence, latencyMs: performance.now() - started, costUsd: 0 };
  }
}
