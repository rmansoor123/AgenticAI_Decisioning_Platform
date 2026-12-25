// backend/agents/core/payment-risk/representment.js
/**
 * Representment packets (spec §7; plan P3 rulings 5, 6). Pure and domain-neutral. A packet is
 * { sections: [{ heading, claims: [{ text, cites: [factId] }] }] }. Facts are stored values only (the services layer builds
 * them); the manual packet states one available fact per claim with a fixed sentence. checkPacket is the "no invented
 * facts" gate applied to every draft AND every analyst edit: exact schema and bounds; every claim cites at least one
 * existing, available fact. Fix round 1 (review I1-I4, controller rulings):
 *  - text is NFKC-normalised, then every heading and claim must be printable ASCII (`non_ascii_text`): no zero-width
 *    character, homoglyph, dash variant or non-ASCII digit can hide a number, topic word or identifier;
 *  - a date-valued fact licenses only its whole ISO date token (YYYY-MM-DD), never its parts; every other number in a
 *    claim equals a cited NUMERIC fact (the phrase "3-D Secure" excepted);
 *  - the enum / boolean facts (3-D Secure outcome, liability shift, CVV, AVS country, delivery) have a value-phrase table
 *    (committed config, passed in as `phrases`): a claim citing one states >= 1 phrase of the cited value and no phrase of
 *    another value of that kind (`contradicts_fact`); a value phrase without a cited fact of its kind is unsupported;
 *  - topic rules match word stems and a fixed synonym list (deliver*, ship*, track*, carrier, signature, receipt, refund*,
 *    zip, postal, billing address, AVS, CVV, authenticat*, 3-D Secure, liability, device*, prior / previous / earlier
 *    order*, dispute*, chargeback*) and apply to headings too (against the section's cited facts);
 *  - no identifier, e-mail address, IPv4 / IPv6 address or PAN-like run anywhere.
 * Agent facts (plan K4 Task 3) exist only on a dispute about a purchase made by a signed agent. With them the check is positive
 * (ruling U21): every claim is an approved sentence of the one fact it cites (the manual sentence or a fixed variant from the
 * phrase table) and every heading is a template heading over its own kinds of fact. The facts show what the mandate allowed, not
 * what the account holder knew or wanted, and no list of forbidden words is complete. A packet that states an agent fact which
 * does not speak against the purchase also states every one that is known to (ruling U24, `adverse_fact_omitted`). A dispute
 * without agent facts is judged by the rules above, as before.
 * Evidence strength counts the category's weights of cited, available, favorable facts (once per kind) over the total.
 */
import { findPanLike, PAN_RUN_RE } from './pan-guard.js';
import { REASON_CATEGORIES } from './disputes.js';
import { THREE_DS_OUTCOMES } from './vocabulary.js';

export const FACT_KINDS = Object.freeze(['three_ds', 'liability_shift', 'cvv_result', 'avs_country', 'device_continuity', 'shipping_continuity', 'prior_undisputed', 'account_age', 'delivery', 'item_class', 'refund_processed', 'amount', 'order_date']);
export const FACT_FIELDS = Object.freeze({
  three_ds: 'checkout.issuer.threeDS', liability_shift: 'checkout.issuer.liabilityShift', cvv_result: 'checkout.issuer.responseCode',
  avs_country: 'checkout.billingCountry~checkout.cardCountry', device_continuity: 'history.sameDeviceOrders', shipping_continuity: 'history.sameShippingOrders',
  prior_undisputed: 'history.priorUndisputedOrders', account_age: 'checkout.accountCreatedAt', delivery: 'fulfilment.delivery', item_class: 'checkout.resaleClass',
  refund_processed: 'losses.refundedUsd', amount: 'checkout.amount', order_date: 'checkout.ts'
});
/** Facts about a purchase made by a signed agent (plan K4 ruling 16). They exist only on a dispute whose checkout names an agent
 *  request and are appended after the 13 kinds above, so a dispute without them keeps its facts, ids, packet and strength. */
export const AGENT_FACT_KINDS = Object.freeze(['agent_signature', 'mandate_signature', 'mandate_scope', 'agent_key', 'mandate_cap', 'mandate_expiry', 'agent_requests', 'charged_account']);
export const AGENT_FACT_FIELDS = Object.freeze({
  agent_signature: 'agentRequest.signatureVerified', mandate_signature: 'mandate.principalSignature', mandate_scope: 'mandate.scope~checkout', agent_key: 'agentKey.standing',
  mandate_cap: 'mandate.scope.perPurchaseCap', mandate_expiry: 'mandate.expiresAt', agent_requests: 'agentRequest.log', charged_account: 'mandate.principal~checkout.account'
});
export const isAgentFact = (f) => AGENT_FACT_KINDS.includes(f?.kind);
export const hasAgentFacts = (facts) => (facts || []).some(isAgentFact);
const section = (heading, kinds, fallback = null) => Object.freeze({ heading, kinds: Object.freeze(kinds), fallback });
const HISTORY = ['device_continuity', 'shipping_continuity', 'prior_undisputed', 'account_age'];
const ORDER = ['amount', 'order_date', 'item_class'];
export const CATEGORY_TEMPLATES = Object.freeze({
  fraud: Object.freeze([section('Cardholder authentication', ['three_ds', 'liability_shift', 'cvv_result', 'avs_country'], 'Card checks'), section('Account history', HISTORY), section('Order', ORDER)]),
  not_received: Object.freeze([section('Delivery', ['delivery']), section('Account history', HISTORY), section('Order', ORDER)]),
  not_as_described: Object.freeze([section('Order', ['item_class', 'amount', 'order_date']), section('Account history', ['prior_undisputed', 'device_continuity'])]),
  credit_not_processed: Object.freeze([section('Refund', ['refund_processed']), section('Order', ['amount', 'order_date'])])
});
const AGENT_SECTION = section('Agent authorization', AGENT_FACT_KINDS);
/** The template of a dispute: agent facts add one section to a fraud packet; every other packet is as before. */
export function templateFor(category, facts) {
  const tpl = CATEGORY_TEMPLATES[category];
  return tpl && category === 'fraud' && hasAgentFacts(facts) ? [tpl[0], AGENT_SECTION, ...tpl.slice(1)] : tpl;
}
export const PACKET_LIMITS = Object.freeze({ sections: 6, claims: 8, text: 300, heading: 80, cites: 6 });
/** Topic stems (ruling I4). A rule fires on a claim (or a heading) and needs a cited, available fact of one of its kinds. */
export const TOPIC_RULES = Object.freeze([
  { re: /3-?D[ -]?S(?:ecure)?\b|\bauthenticat\w*/i, kinds: ['three_ds'], code: 'unsupported_authentication_claim' },
  { re: /\bc(?:vv|vc)2?\b|\bsecurity codes?\b/i, kinds: ['cvv_result'], code: 'unsupported_cvv_claim' },
  { re: /\bavs\b|\bbilling (?:address\w*|country)\b|\baddress verification\b|\bzip\w*|\bpostal\w*|\bpostcode\w*/i, kinds: ['avs_country'], code: 'unsupported_avs_claim' },
  { re: /\bdeliver\w*|\bship(?!ping address)\w*|\btrack\w*|\bcarrier\w*|\bsignature\w*|\breceipt\w*/i, kinds: ['delivery'], code: 'unsupported_delivery_claim' },
  { re: /\brefund\w*/i, kinds: ['refund_processed'], code: 'unsupported_refund_claim' },
  { re: /\bliabilit\w*/i, kinds: ['liability_shift'], code: 'unsupported_liability_claim' },
  { re: /\bdevice\w*/i, kinds: ['device_continuity'], code: 'unsupported_device_claim' },
  { re: /\bshipping address\w*/i, kinds: ['shipping_continuity'], code: 'unsupported_history_claim' },
  { re: /\b(?:prior|previous|earlier)(?: \w+)? orders?\b/i, kinds: ['prior_undisputed', 'device_continuity', 'shipping_continuity'], code: 'unsupported_history_claim' },
  { re: /\b(?:un)?disput\w*|\bchargeback\w*/i, kinds: ['prior_undisputed'], code: 'unsupported_history_claim' }
].map(r => Object.freeze({ ...r, kinds: Object.freeze(r.kinds) })));
/** The enum / boolean fact kinds and the values the value-phrase table must cover (ruling I3). */
export const VALUE_PHRASE_KINDS = Object.freeze({
  three_ds: THREE_DS_OUTCOMES, liability_shift: Object.freeze(['true', 'false']), cvv_result: Object.freeze(['match']),
  avs_country: Object.freeze(['match', 'mismatch']), delivery: Object.freeze(['digital_goods'])
});
export const AGENT_VALUE_PHRASE_KINDS = Object.freeze({
  agent_signature: Object.freeze(['verified', 'not_verified']), mandate_signature: Object.freeze(['valid', 'invalid']),
  mandate_scope: Object.freeze(['in_scope', 'out_of_scope']), agent_key: Object.freeze(['good', 'suspected', 'compromised']),
  charged_account: Object.freeze(['same', 'different'])
});
const VALUE_KIND_CODE = Object.freeze({ three_ds: 'unsupported_authentication_claim', liability_shift: 'unsupported_liability_claim', cvv_result: 'unsupported_cvv_claim', avs_country: 'unsupported_avs_claim', delivery: 'unsupported_delivery_claim' });
const IPV6 = String.raw`\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b|::[0-9a-f]{1,4}\b`;
/** Every identifier prefix of the platform, once: the check refuses them and the redaction removes the whole token. */
const ID_PREFIXES = String.raw`\b(?:CHK|BYR|SLR|PSIM|PDS|PDR|PDE|PEV|PLS|PLG|PCE|PIE|PAC|PHD|CASE|KOP|KAG|KKY|KPC|KMD|KRQ|KRS|KEV|KVR|KAC|KPG|KBV|KFM|KRE|KLB|KLG|KSIM)-`;
const EVENT_PREFIXES = 'RE-(?:PAY|KYA)';
const PAY_HASHES = '(?:ctok|cfp|adr|dvk|ipk)_';
const KEYED_HASHES = '(?<![a-z])k(?:pr|ln|rg|dm|nc|ip|kh|rv|in|dv|ds|ir|pm|cp)_';
const IPV4 = String.raw`\b\d{1,3}(?:\.\d{1,3}){3}\b`;
export const IDENTITY_TEXT_RE = new RegExp([ID_PREFIXES, EVENT_PREFIXES, PAY_HASHES, KEYED_HASHES, '@', IPV4, IPV6].join('|'), 'i');
/** Redaction for stored drafts: the WHOLE identifier token (prefix and body), e-mail address, IP address and PAN-like run. */
const REDACT_RE = new RegExp([
  `${ID_PREFIXES}[A-Za-z0-9-]*`, `${EVENT_PREFIXES}[A-Za-z0-9-]*`, String.raw`\b${PAY_HASHES}\w*`, String.raw`${KEYED_HASHES}\w*`,
  String.raw`[\w.+-]*@[\w-]*(?:\.[\w-]+)*`, IPV4, IPV6, PAN_RUN_RE.source
].join('|'), 'gi');

/** Manual sentence around the cited value's first phrase (the phrase itself comes from the committed table). */
const cap = (p) => p.charAt(0).toUpperCase() + p.slice(1);
const MANUAL_FORMAT = Object.freeze({
  three_ds: (p) => `3-D Secure result: ${p}.`, liability_shift: (p) => `${cap(p)}.`, cvv_result: (p) => `${cap(p)}.`,
  avs_country: (p) => `AVS (country level): ${p}.`, delivery: (p) => `${cap(p)}: delivered electronically, no physical delivery.`,
  agent_signature: (p) => `${cap(p)}.`, mandate_signature: (p) => `${cap(p)}.`, mandate_scope: (p) => `${cap(p)}.`, agent_key: (p) => `${cap(p)}.`, charged_account: (p) => `${cap(p)}.`
});
const valueKey = (v) => String(v);
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const money = (v) => `$${Number(v).toFixed(2)}`;

/** The manual sentence of one fact. Enum / boolean kinds need the value-phrase table (null without it or for an unlisted value). */
export function claimTextFor(f, phrases = null) {
  if (f && Object.hasOwn(MANUAL_FORMAT, f.kind)) {
    const p = phrases?.[f.kind]?.[valueKey(f.value)]?.[0];
    return typeof p === 'string' ? MANUAL_FORMAT[f.kind](p) : null;
  }
  switch (f?.kind) {
    case 'device_continuity': return `${count(f.value, 'earlier approved order', 'earlier approved orders')} from the same device.`;
    case 'shipping_continuity': return `${count(f.value, 'earlier approved order', 'earlier approved orders')} to the same shipping address.`;
    case 'prior_undisputed': return `${count(f.value, 'earlier approved order', 'earlier approved orders')} with no dispute.`;
    case 'account_age': return `Account age at the time of the order: ${count(f.value, 'day', 'days')}.`;
    case 'item_class': return `Item category: ${f.value}.`;
    case 'refund_processed': return `Refund already processed: ${money(f.value)}.`;
    case 'amount': return `Order amount: ${money(f.value)}.`;
    case 'mandate_cap': return `Limit per purchase stated in the mandate: ${money(f.value)}.`;
    case 'mandate_expiry': return `Expiry date stated in the mandate: ${f.value}.`;
    case 'agent_requests': return `Agent requests logged for this purchase: ${f.value}.`;
    case 'order_date': return `Order date: ${f.value}.`;
    default: return null;
  }
}

/** The sentences a claim about this fact may use on a dispute with agent facts: the manual sentence first, then one per further
 *  phrase of the committed table. None for an unavailable fact. */
export function approvedSentences(f, phrases) {
  if (f?.available !== true) return [];
  if (Object.hasOwn(MANUAL_FORMAT, f.kind)) return (phrases?.[f.kind]?.[valueKey(f.value)] ?? []).map(MANUAL_FORMAT[f.kind]);
  const text = claimTextFor(f);
  return text === null ? [] : [text];
}

/** Agent facts without their phrases would skip the value check: refused like a missing table. */
const lacksPhrases = (facts, phrases) => !isObj(phrases) || (facts || []).some(f => Object.hasOwn(AGENT_VALUE_PHRASE_KINDS, f?.kind) && !Object.hasOwn(phrases, f.kind));
const phrasesRequired = () => Object.assign(new Error('value_phrases_required'), { code: 'value_phrases_required' });

/** The deterministic packet: one available fact per claim, in the category template's order. A heading whose topic the
 *  section's cited facts do not support (e.g. no 3-D Secure result) falls back to the template's neutral heading. */
export function manualPacket(facts, category, { phrases } = {}) {
  if (lacksPhrases(facts, phrases)) throw phrasesRequired();
  const tpl = templateFor(category, facts);
  if (!tpl) throw Object.assign(new Error('unknown_category'), { code: 'unknown_category' });
  const byKind = new Map(facts.map(f => [f.kind, f]));
  const sections = tpl.map(s => {
    const used = s.kinds.map(k => byKind.get(k)).filter(f => f && f.available === true && claimTextFor(f, phrases) !== null).slice(0, PACKET_LIMITS.claims);
    const heading = headingCodes(s.heading, used, phrases).size ? (s.fallback ?? 'Evidence') : s.heading;
    return { heading, claims: used.map(f => ({ text: claimTextFor(f, phrases), cites: [f.id] })) };
  }).filter(s => s.claims.length);
  if (sections.length) return { sections };
  const amount = byKind.get('amount');
  return { sections: [{ heading: 'Order', claims: [{ text: claimTextFor(amount, phrases), cites: [amount.id] }] }] };
}

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o, keys) => Object.keys(o).every(k => keys.includes(k));
const NUMBER_RE = /\d+(?:\.\d+)?/g;
const DATE_TOKEN_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_PHRASES = /3-?D[ -]?S(?:ecure)?/gi;
const PRINTABLE_ASCII_RE = /^[\x20-\x7E]*$/;
/** The one normalisation of packet text (ruling I1), used by checkPacket and sanitizePacket. */
const normText = (t) => String(t).normalize('NFKC');
const identityIn = (t) => IDENTITY_TEXT_RE.test(t) || findPanLike(t) !== null;
const escapeRe = (p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const phraseIn = (lower, p) => new RegExp(`(?<![a-z0-9])${escapeRe(p.toLowerCase())}(?![a-z0-9])`).test(lower);

/** Ruling I2: dates are whole tokens licensed by a cited date-valued fact; other numbers by cited numeric facts only. */
function inventedNumber(text, usable) {
  const dates = new Set(usable.filter(f => typeof f.value === 'string' && ISO_DATE_RE.test(f.value)).map(f => f.value));
  let bad = false;
  const rest = text.replace(SAFE_PHRASES, ' ').replace(DATE_TOKEN_RE, (d) => { if (!dates.has(d)) bad = true; return ' '; });
  const allowed = usable.filter(f => typeof f.value === 'number' && Number.isFinite(f.value)).map(f => f.value);
  return bad || (rest.match(NUMBER_RE) || []).map(Number).some(n => !allowed.some(a => Math.abs(a - n) < 1e-9));
}

/** Topic and value-phrase codes of a text against the usable (cited, available) facts. `stated`: a claim must state the
 *  value of every enum / boolean fact it cites; a heading only must not contradict its section's facts. */
function topicCodes(text, usable, phrases, { stated }) {
  const out = new Set();
  const kinds = new Set(usable.map(f => f.kind));
  for (const rule of TOPIC_RULES) if (rule.re.test(text) && !rule.kinds.some(k => kinds.has(k))) out.add(rule.code);
  const lower = text.toLowerCase();
  for (const kind of Object.keys(phrases)) {
    const table = phrases[kind];
    const present = Object.keys(table).filter(v => table[v].some(p => phraseIn(lower, p)));
    const cited = usable.filter(f => f.kind === kind);
    if (present.length && !cited.length && VALUE_KIND_CODE[kind]) out.add(VALUE_KIND_CODE[kind]);
    for (const f of cited) {
      const own = valueKey(f.value);
      if (present.some(v => v !== own) || (stated && !present.includes(own))) out.add('contradicts_fact');
    }
  }
  return out;
}

function headingCodes(heading, usable, phrases) {
  const h = normText(heading);
  const out = new Set();
  if (!PRINTABLE_ASCII_RE.test(h)) { out.add('non_ascii_text'); return out; }
  if (/\d/.test(h)) out.add('heading_has_number');
  if (identityIn(h)) out.add('identity_in_text');
  for (const c of topicCodes(h, usable, phrases, { stated: false })) out.add(c);
  return out;
}

/** Ruling U21: text is compared without regard to case, spacing or Unicode compatibility form. */
const sameText = (t) => normText(t).trim().replace(/\s+/g, ' ').toLowerCase();
/** Template heading -> its spelling and the fact kinds that may stand under it. `Evidence` is manualPacket's neutral fallback. */
const TEMPLATE_HEADINGS = new Map([[sameText('Evidence'), { heading: 'Evidence', kinds: new Set([...FACT_KINDS, ...AGENT_FACT_KINDS]) }]]);
for (const s of [...Object.values(CATEGORY_TEMPLATES).flat(), AGENT_SECTION]) for (const heading of [s.heading, s.fallback]) {
  if (heading) TEMPLATE_HEADINGS.set(sameText(heading), { heading, kinds: new Set([...(TEMPLATE_HEADINGS.get(sameText(heading))?.kinds ?? []), ...s.kinds]) });
}
const approvedForm = (text, f, phrases) => approvedSentences(f, phrases).find(s => sameText(s) === sameText(text));
/** The positive check of a dispute with agent facts. A further cited fact would be one that the sentence does not state. */
function approvedClaimCodes(text, usable, phrases) {
  const approved = usable.length === 1 && approvedForm(text, usable[0], phrases) !== undefined;
  return [...(approved ? [] : ['not_approved_sentence']), ...(identityIn(text) ? ['identity_in_text'] : [])];
}
/** A template heading also needs the cited fact its topic claims, as on every dispute ("Cardholder authentication": 3-D Secure). */
function approvedHeadingCodes(heading, usable, phrases) {
  const h = normText(heading);
  if (!PRINTABLE_ASCII_RE.test(h)) return ['non_ascii_text'];
  const known = TEMPLATE_HEADINGS.get(sameText(h));
  return [
    ...(known && usable.every(f => known.kinds.has(f.kind)) ? [] : ['heading_not_in_template']),
    ...(known ? topicCodes(h, usable, phrases, { stated: false }) : []), ...(identityIn(h) ? ['identity_in_text'] : [])
  ];
}
/** An accepted packet as it is stored: on a dispute with agent facts the approved sentences and template headings themselves, not
 *  the form that was typed or drafted. Only for a packet that checkPacket accepts; any other dispute's packet is returned as is. */
export function approvedPacket(packet, facts, { phrases } = {}) {
  if (!hasAgentFacts(facts)) return packet;
  const byId = new Map(facts.map(f => [f.id, f]));
  return { sections: packet.sections.map(s => ({
    heading: TEMPLATE_HEADINGS.get(sameText(s.heading)).heading,
    claims: s.claims.map(c => ({ text: approvedForm(c.text, byId.get(c.cites[0]), phrases), cites: [c.cites[0]] }))
  })) };
}

export function checkPacket(packet, facts, { phrases } = {}) {
  if (lacksPhrases(facts, phrases)) throw phrasesRequired();
  const positive = hasAgentFacts(facts);
  const byId = new Map((facts || []).map(f => [f.id, f]));
  const codes = new Set();
  const claims = [];
  const stated = new Set();
  if (!isObj(packet) || !onlyKeys(packet, ['sections']) || !Array.isArray(packet.sections) || packet.sections.length < 1 || packet.sections.length > PACKET_LIMITS.sections) return { ok: false, codes: ['schema_invalid'], claims };
  packet.sections.forEach((s, si) => {
    if (!isObj(s) || !onlyKeys(s, ['heading', 'claims']) || typeof s.heading !== 'string' || s.heading.length < 1 || s.heading.length > PACKET_LIMITS.heading
      || !Array.isArray(s.claims) || s.claims.length < 1 || s.claims.length > PACKET_LIMITS.claims) { codes.add('schema_invalid'); return; }
    const sectionUsable = [];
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
        sectionUsable.push(...usable);
        for (const f of usable) stated.add(f);
        const text = normText(c.text);
        if (!PRINTABLE_ASCII_RE.test(text)) {
          own.add('non_ascii_text');   // ruling I1: nothing else is judged on text a rule could be blind to
        } else if (positive) {
          for (const x of approvedClaimCodes(text, usable, phrases)) own.add(x);
        } else {
          if (inventedNumber(text, usable)) own.add('invented_number');
          for (const x of topicCodes(text, usable, phrases, { stated: true })) own.add(x);
          if (identityIn(text)) own.add('identity_in_text');
        }
      }
      for (const x of own) codes.add(x);
      claims.push({ section: si, claim: ci, codes: [...own].sort() });
    });
    for (const x of positive ? approvedHeadingCodes(s.heading, sectionUsable, phrases) : headingCodes(s.heading, sectionUsable, phrases)) codes.add(x);
  });
  // Ruling U24. The mandate's limit, date and the request count speak for the purchase as well.
  if ([...stated].some(f => isAgentFact(f) && !isAdverse(f)) && facts.some(f => isAdverse(f) && !stated.has(f))) codes.add('adverse_fact_omitted');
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

/** What the agent facts say about the purchase: `supports` only when the agent and the mandate were genuine, the purchase was inside
 *  the mandate, the key was good and the mandate belongs to the charged account; `contradicts` when any one is known to fail; else `incomplete`. It says nothing about whether
 *  the agent was manipulated, and it is never part of evidenceStrength (plan K4 ruling 17). */
const AGENT_SUPPORT = Object.freeze({ agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', charged_account: 'same' });
const AGENT_AGAINST = Object.freeze({ agent_signature: ['not_verified'], mandate_signature: ['invalid'], mandate_scope: ['out_of_scope'], agent_key: ['compromised'], charged_account: ['different'] });
/** Known to speak against the purchase, a suspicion included (ruling U24). An unknown value is not adverse. */
export const isAdverse = (f) => f?.available === true && Object.hasOwn(AGENT_SUPPORT, f.kind) && f.value !== AGENT_SUPPORT[f.kind];
export function agentEvidenceVerdict(facts, citedIds = null) {
  const cited = citedIds && new Set(citedIds);
  const value = new Map((facts || []).filter(f => f.available === true && (!cited || cited.has(f.id))).map(f => [f.kind, f.value]));
  const kinds = Object.keys(AGENT_SUPPORT);
  if (kinds.some(k => AGENT_AGAINST[k].includes(value.get(k)))) return 'contradicts';
  return kinds.every(k => value.get(k) === AGENT_SUPPORT[k]) ? 'supports' : 'incomplete';
}

/** Ruling U22: the kinds that are worse now than in `stored`: good, then unknown, then suspected, then known to fail. Not the
 *  mandate's limit or date and not the number of requests, which say nothing against the purchase. */
const badness = (kind, f) => (f?.available !== true ? 1 : f.value === AGENT_SUPPORT[kind] ? 0 : AGENT_AGAINST[kind].includes(f.value) ? 3 : 2);
export function agentFactsWorse(stored, present) {
  const of = (facts, kind) => facts.find(f => f.kind === kind);
  return Object.keys(AGENT_SUPPORT).filter(k => badness(k, of(present, k)) > badness(k, of(stored, k))).sort();
}

/** Ruling U27: a known adverse fact stays when the present answer does not know it, marked with the time since when it is not
 *  confirmed. `known`: the facts known so far; the first of a kind counts. Any value the answer does know replaces it. */
export const keepKnownAdverse = (known, present, at) => present.map(f => {
  const was = f.available === true ? null : known.find(k => k.kind === f.kind);
  return isAdverse(was) ? { ...f, value: was.value, available: true, notConfirmedSince: was.notConfirmedSince ?? at } : f;
});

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
  // Ruling I1: the same NFKC normalisation as the check; invisible characters dropped, dash variants mapped to '-', any
  // other non-ASCII character shown as '?', so no identifier survives redaction by hiding behind Unicode.
  const ascii = (t) => normText(t ?? '').replace(/[\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[^\x20-\x7E]/g, '?');
  const clean = (t, max) => ascii(t).slice(0, max * 2).replace(REDACT_RE, '[redacted]').slice(0, max);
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

/** The committed value-phrase table (ruling I3): exactly the enum / boolean kinds, every value of `kinds`
 *  covered (extra values, e.g. a CVV mismatch, allowed), phrases printable ASCII without digits, no phrase of one value
 *  inside a phrase of another value of the same kind, and each value's manual sentence free of other values' phrases. */
export function validateValuePhrases(table, kinds = VALUE_PHRASE_KINDS) {
  const fail = (m) => { throw Object.assign(new Error(`value phrases invalid: ${m}`), { code: 'value_phrases_invalid' }); };
  if (!isObj(table)) fail('shape');
  if (Object.keys(table).sort().join() !== Object.keys(kinds).sort().join()) fail('kinds');
  const out = {};
  for (const [kind, required] of Object.entries(kinds)) {
    const t = table[kind];
    if (!isObj(t)) fail(kind);
    const values = Object.keys(t).filter(v => t[v] !== undefined);
    for (const v of required) if (!values.includes(v)) fail(`${kind}.${v} missing`);
    for (const v of values) {
      const ps = t[v];
      if (!Array.isArray(ps) || ps.length < 1 || !ps.every(p => typeof p === 'string' && p.length >= 2 && p.length <= 80 && p === p.trim() && PRINTABLE_ASCII_RE.test(p) && !/\d/.test(p))) fail(`${kind}.${v}`);
    }
    for (const a of values) for (const b of values) {
      if (a === b) continue;
      if (t[a].some(pa => t[b].some(pb => phraseIn(pa.toLowerCase(), pb)))) fail(`${kind}.${a} contains a ${b} phrase`);
      if (t[b].some(pb => phraseIn(MANUAL_FORMAT[kind](t[a][0]).toLowerCase(), pb))) fail(`${kind}.${a} manual sentence contains a ${b} phrase`);
    }
    out[kind] = Object.freeze(Object.fromEntries(values.map(v => [v, Object.freeze([...t[v]])])));
  }
  return Object.freeze(out);
}
