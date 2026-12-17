// backend/agents/core/payment-risk/representment.js
/**
 * Representment packets (spec §7; plan P3 rulings 5, 6). Pure and domain-neutral. A packet is
 * { sections: [{ heading, claims: [{ text, cites: [factId] }] }] }. Facts are stored values only (the services layer builds
 * them); the manual packet states one available fact per claim with a fixed sentence. checkPacket is the "no invented
 * facts" gate applied to every draft AND every analyst edit: exact schema and bounds; every claim cites at least one
 * existing, available fact; every number in a claim equals a number of a cited fact (the phrase "3-D Secure" excepted);
 * topic words (authentication, CVV, AVS / billing, delivery / tracking / carrier / signature, refund, liability) need a
 * cited fact of that kind; no identifier, e-mail address, IP address or PAN-like run anywhere. Evidence strength counts
 * the category's weights of cited, available, favorable facts (once per kind) over the category total.
 */
import { findPanLike, PAN_RUN_RE } from './pan-guard.js';
import { REASON_CATEGORIES } from './disputes.js';

export const FACT_KINDS = Object.freeze(['three_ds', 'liability_shift', 'cvv_result', 'avs_country', 'device_continuity', 'shipping_continuity', 'prior_undisputed', 'account_age', 'delivery', 'item_class', 'refund_processed', 'amount', 'order_date']);
export const FACT_FIELDS = Object.freeze({
  three_ds: 'checkout.issuer.threeDS', liability_shift: 'checkout.issuer.liabilityShift', cvv_result: 'checkout.issuer.responseCode',
  avs_country: 'checkout.billingCountry~checkout.cardCountry', device_continuity: 'history.sameDeviceOrders', shipping_continuity: 'history.sameShippingOrders',
  prior_undisputed: 'history.priorUndisputedOrders', account_age: 'checkout.accountCreatedAt', delivery: 'fulfilment.delivery', item_class: 'checkout.resaleClass',
  refund_processed: 'losses.refundedUsd', amount: 'checkout.amount', order_date: 'checkout.ts'
});
const section = (heading, kinds) => Object.freeze({ heading, kinds: Object.freeze(kinds) });
const HISTORY = ['device_continuity', 'shipping_continuity', 'prior_undisputed', 'account_age'];
const ORDER = ['amount', 'order_date', 'item_class'];
export const CATEGORY_TEMPLATES = Object.freeze({
  fraud: Object.freeze([section('Cardholder authentication', ['three_ds', 'liability_shift', 'cvv_result', 'avs_country']), section('Account history', HISTORY), section('Order', ORDER)]),
  not_received: Object.freeze([section('Delivery', ['delivery']), section('Account history', HISTORY), section('Order', ORDER)]),
  not_as_described: Object.freeze([section('Order', ['item_class', 'amount', 'order_date']), section('Account history', ['prior_undisputed', 'device_continuity'])]),
  credit_not_processed: Object.freeze([section('Refund', ['refund_processed']), section('Order', ['amount', 'order_date'])])
});
export const PACKET_LIMITS = Object.freeze({ sections: 6, claims: 8, text: 300, heading: 80, cites: 6 });
export const TOPIC_RULES = Object.freeze([
  { re: /3-?D[ -]?S(?:ecure)?|authenticat/i, kind: 'three_ds', code: 'unsupported_authentication_claim' },
  { re: /\b(?:cvv|cvc|security code)\b/i, kind: 'cvv_result', code: 'unsupported_cvv_claim' },
  { re: /\bavs\b|\bbilling (?:address|country)\b/i, kind: 'avs_country', code: 'unsupported_avs_claim' },
  { re: /\bdeliver(?:ed|y|s)?\b|\btracking\b|\bcarrier\b|\bsignature\b/i, kind: 'delivery', code: 'unsupported_delivery_claim' },
  { re: /\brefund(?:ed|s)?\b/i, kind: 'refund_processed', code: 'unsupported_refund_claim' },
  { re: /\bliability\b/i, kind: 'liability_shift', code: 'unsupported_liability_claim' }
].map(r => Object.freeze(r)));
export const IDENTITY_TEXT_RE = /\b(?:CHK|BYR|SLR|PSIM|PDS|PDR|PDE|PEV|PLS|PLG|PCE|PIE|PAC|PHD|CASE)-|RE-PAY|ctok_|cfp_|adr_|dvk_|ipk_|@|\b\d{1,3}(?:\.\d{1,3}){3}\b/i;
/** Redaction for stored drafts: the WHOLE identifier token (prefix and body), e-mail address, IP address and PAN-like run. */
const REDACT_RE = new RegExp([
  String.raw`\b(?:CHK|BYR|SLR|PSIM|PDS|PDR|PDE|PEV|PLS|PLG|PCE|PIE|PAC|PHD|CASE)-[A-Za-z0-9-]*`, String.raw`RE-PAY[A-Za-z0-9-]*`,
  String.raw`\b(?:ctok|cfp|adr|dvk|ipk)_\w*`, String.raw`[\w.+-]*@[\w-]*(?:\.[\w-]+)*`, String.raw`\b\d{1,3}(?:\.\d{1,3}){3}\b`, PAN_RUN_RE.source
].join('|'), 'gi');

const THREE_DS_TEXT = Object.freeze({ not_attempted: 'not attempted', frictionless: 'frictionless authentication', challenge_passed: 'challenge passed', challenge_failed: 'challenge failed', abandoned: 'abandoned' });
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const money = (v) => `$${Number(v).toFixed(2)}`;

export function claimTextFor(f) {
  switch (f?.kind) {
    case 'three_ds': return `3-D Secure result: ${THREE_DS_TEXT[f.value] ?? 'unknown'}.`;
    case 'liability_shift': return `Liability shifted to the issuer: ${f.value === true ? 'yes' : 'no'}.`;
    case 'cvv_result': return 'Card security code (CVV) check: match.';
    case 'avs_country': return f.value === 'match' ? 'Billing country matches the card issuing country (AVS, country level).' : 'Billing country differs from the card issuing country (AVS, country level).';
    case 'device_continuity': return `${count(f.value, 'earlier approved order', 'earlier approved orders')} from the same device.`;
    case 'shipping_continuity': return `${count(f.value, 'earlier approved order', 'earlier approved orders')} to the same shipping address.`;
    case 'prior_undisputed': return `${count(f.value, 'earlier approved order', 'earlier approved orders')} with no dispute.`;
    case 'account_age': return `Account age at the time of the order: ${count(f.value, 'day', 'days')}.`;
    case 'delivery': return 'Digital goods: delivered electronically, no physical delivery.';
    case 'item_class': return `Item category: ${f.value}.`;
    case 'refund_processed': return `Refund already processed: ${money(f.value)}.`;
    case 'amount': return `Order amount: ${money(f.value)}.`;
    case 'order_date': return `Order date: ${f.value}.`;
    default: return null;
  }
}

export function manualPacket(facts, category) {
  const tpl = CATEGORY_TEMPLATES[category];
  if (!tpl) throw Object.assign(new Error('unknown_category'), { code: 'unknown_category' });
  const byKind = new Map(facts.map(f => [f.kind, f]));
  const sections = tpl.map(s => ({
    heading: s.heading,
    claims: s.kinds.map(k => byKind.get(k)).filter(f => f && f.available === true).map(f => ({ text: claimTextFor(f), cites: [f.id] })).slice(0, PACKET_LIMITS.claims)
  })).filter(s => s.claims.length);
  if (sections.length) return { sections };
  const amount = byKind.get('amount');
  return { sections: [{ heading: 'Order', claims: [{ text: claimTextFor(amount), cites: [amount.id] }] }] };
}

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o, keys) => Object.keys(o).every(k => keys.includes(k));
const NUMBER_RE = /\d+(?:\.\d+)?/g;
const SAFE_PHRASES = /3-?D[ -]?S(?:ecure)?/gi;
const numbersOf = (v) => (typeof v === 'number' && Number.isFinite(v) ? [v] : typeof v === 'string' ? (v.match(NUMBER_RE) || []).map(Number) : []);
const identityIn = (t) => IDENTITY_TEXT_RE.test(t) || findPanLike(t) !== null;

function inventedNumber(text, usable) {
  const allowed = usable.flatMap(f => numbersOf(f.value));
  return (text.replace(SAFE_PHRASES, '').match(NUMBER_RE) || []).map(Number).some(n => !allowed.some(a => Math.abs(a - n) < 1e-9));
}

export function checkPacket(packet, facts) {
  const byId = new Map((facts || []).map(f => [f.id, f]));
  const codes = new Set();
  const claims = [];
  if (!isObj(packet) || !onlyKeys(packet, ['sections']) || !Array.isArray(packet.sections) || packet.sections.length < 1 || packet.sections.length > PACKET_LIMITS.sections) return { ok: false, codes: ['schema_invalid'], claims };
  packet.sections.forEach((s, si) => {
    if (!isObj(s) || !onlyKeys(s, ['heading', 'claims']) || typeof s.heading !== 'string' || s.heading.length < 1 || s.heading.length > PACKET_LIMITS.heading
      || !Array.isArray(s.claims) || s.claims.length < 1 || s.claims.length > PACKET_LIMITS.claims) { codes.add('schema_invalid'); return; }
    if (/\d/.test(s.heading)) codes.add('heading_has_number');
    if (identityIn(s.heading)) codes.add('identity_in_text');
    s.claims.forEach((c, ci) => {
      const own = new Set();
      if (!isObj(c) || !onlyKeys(c, ['text', 'cites']) || typeof c.text !== 'string' || c.text.length < 1 || c.text.length > PACKET_LIMITS.text || !Array.isArray(c.cites)) {
        own.add('schema_invalid');
      } else {
        if (c.cites.length === 0) own.add('uncited_claim');
        if (c.cites.length > PACKET_LIMITS.cites || !c.cites.every(x => typeof x === 'string')) own.add('schema_invalid');
        const cited = c.cites.map(id => byId.get(id));
        if (cited.some(f => !f)) own.add('unknown_fact');
        if (cited.some(f => f && f.available !== true)) own.add('cites_unavailable_fact');
        const usable = cited.filter(f => f && f.available === true);
        if (inventedNumber(c.text, usable)) own.add('invented_number');
        for (const rule of TOPIC_RULES) if (rule.re.test(c.text) && !usable.some(f => f.kind === rule.kind)) own.add(rule.code);
        if (identityIn(c.text)) own.add('identity_in_text');
      }
      for (const x of own) codes.add(x);
      claims.push({ section: si, claim: ci, codes: [...own].sort() });
    });
  });
  return { ok: codes.size === 0, codes: [...codes].sort(), claims };
}

export const citedFactIds = (packet) => [...new Set((packet?.sections || []).flatMap(s => (s.claims || []).flatMap(c => (Array.isArray(c.cites) ? c.cites : []))))].filter(x => typeof x === 'string').sort();

export function isFavorable(f) {
  if (!f || f.available !== true) return false;
  switch (f.kind) {
    case 'three_ds': return f.value === 'frictionless' || f.value === 'challenge_passed';
    case 'liability_shift': return f.value === true;
    case 'cvv_result':
    case 'avs_country': return f.value === 'match';
    case 'device_continuity':
    case 'shipping_continuity': return Number(f.value) >= 1;
    case 'prior_undisputed': return Number(f.value) >= 2;
    case 'account_age': return Number(f.value) >= 90;
    case 'delivery': return f.value === 'digital_goods';
    case 'refund_processed': return Number(f.value) > 0;
    default: return false;
  }
}

export function evidenceStrength({ facts, citedIds, category, weights }) {
  const w = weights?.[category];
  if (!w) return 0;
  const total = Object.values(w).reduce((s, x) => s + x, 0);
  if (!(total > 0)) return 0;
  const cited = citedIds instanceof Set ? citedIds : new Set(citedIds || []);
  const kinds = new Set((facts || []).filter(f => cited.has(f.id) && isFavorable(f)).map(f => f.kind));
  return Math.round(([...kinds].reduce((s, k) => s + (w[k] || 0), 0) / total) * 1e4) / 1e4;
}

/** A draft as stored for the analyst: only the schema's keys, strings cut to the limits, identifiers redacted. */
export function sanitizePacket(value) {
  if (!isObj(value) || !Array.isArray(value.sections)) return null;
  const clean = (t, max) => String(t ?? '').slice(0, max * 2).replace(REDACT_RE, '[redacted]').slice(0, max);
  return {
    sections: value.sections.slice(0, PACKET_LIMITS.sections).filter(isObj).map(s => ({
      heading: clean(s.heading, PACKET_LIMITS.heading),
      claims: (Array.isArray(s.claims) ? s.claims : []).slice(0, PACKET_LIMITS.claims).filter(isObj).map(c => ({ text: clean(c.text, PACKET_LIMITS.text), cites: (Array.isArray(c.cites) ? c.cites : []).filter(x => typeof x === 'string' && /^F\d{1,2}$/.test(x)).slice(0, PACKET_LIMITS.cites) }))
    }))
  };
}

export function validateEvidenceWeights(cfg) {
  const fail = (m) => { throw Object.assign(new Error(`evidence weights invalid: ${m}`), { code: 'evidence_weights_invalid' }); };
  if (!isObj(cfg) || typeof cfg.version !== 'string' || !isObj(cfg.weights)) fail('shape');
  for (const c of REASON_CATEGORIES) {
    const w = cfg.weights[c];
    if (!isObj(w)) fail(`missing ${c}`);
    for (const [k, v] of Object.entries(w)) if (!FACT_KINDS.includes(k) || !(Number.isFinite(v) && v >= 0)) fail(`${c}.${k}`);
    if (!(Object.values(w).reduce((s, x) => s + x, 0) > 0)) fail(`${c} total`);
  }
  if (Object.keys(cfg.weights).some(c => !REASON_CATEGORIES.includes(c))) fail('unknown category');
  return Object.freeze({ version: cfg.version, weights: Object.freeze(Object.fromEntries(Object.entries(cfg.weights).map(([c, w]) => [c, Object.freeze({ ...w })]))) });
}
