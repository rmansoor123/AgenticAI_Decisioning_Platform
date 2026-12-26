// backend/agents/core/agent-identity/liability.js
/** Who should carry the loss of a disputed agent purchase (spec §7, plan K4 rulings 1-3, U1-U5, U10, U16-U20, U34). liability-rules.json is the
 *  one definition: the order of the rules, their conditions and every word a finding uses. Pure and deterministic; it only
 *  PROPOSES: a person decides. Everything unclear proposes nobody (party null). The principal is never proposed (U34): the
 *  rules named real victims as often as people who denied their own purchase. A person can still choose the principal,
 *  and records that contradict each other blame nobody, whatever else is known. What it is not
 *  told about in the list below (behaviour, farms, reputation) it does not read: that is context, not proof. */
import { readFileSync } from 'fs';
import { INVALID_CODES, UNVERIFIED_CODES, isKnownCode } from './reason-codes.js';

const deepFreeze = (o) => { if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
/** The detector's numbers stand in the file once; the texts name them in braces. */
function loadRules() {
  const defs = JSON.parse(readFileSync(new URL('./liability-rules.json', import.meta.url), 'utf8'));
  const fill = (text) => text.replace(FIGURE, quoted(defs.detector)).replace(/\{(\w+)\}/g, (_m, k) => defs.detector[k]);
  return deepFreeze({ ...defs, rules: defs.rules.map(r => ({ ...r, text: fill(r.text) })), notes: Object.fromEntries(Object.entries(defs.notes).map(([code, text]) => [code, fill(text)])) });
}

/** The held-out figure belongs to one detector version, which the texts name. */
const FIGURE = 'the detector found {found} of {of} in its held-out test';
const quoted = ({ version, found, of }) => `the detector ${version} found ${found} of ${of} in its held-out test`;
/** The detector with the page classifier has figures of another kind (kya-page-held-out-v3.json, which a test compares): pages, and purchases
 *  from level 2 up in the first assessment, at the checkout, and in the later one (`interval`: 95 %, in percent);
 *  `laterOthers`: purchases no page had manipulated that the later one flagged. A text quotes those of the check it rests on. */
export const PAGE_FIGURES = deepFreeze({ 'kya-hijack-v3': { pages: { found: 47, of: 80 }, atCheckout: { found: 0, of: 24 }, later: { found: 19, of: 24, interval: [60, 91] }, laterOthers: { found: 18, of: 1811 } } });
const share = ({ found, of }) => `${found} of ${of.toLocaleString('en-US')}`;
/** An ISO time for a reader, to the minute. */
const minuteOf = (iso) => `${iso.slice(0, 10)} at ${iso.slice(11, 16)} UTC`;
/** What the texts say of a detector that is not the quoted one. `laterAt`: when the later check was made, if the answer rests on it. */
function otherFigure(used, detector, laterAt) {
  const f = Object.hasOwn(PAGE_FIGURES, used) ? PAGE_FIGURES[used] : null;
  if (!f) return `the held-out figure of the detector ${used} is not measured; ${detector.version} found ${share(detector)} in its own`;
  const pages = `the detector ${used} found ${share(f.pages)} manipulated pages in its held-out test`;
  return laterAt
    ? `${pages}, and ${share(f.later)} manipulated purchases in the later check, which was made here on ${minuteOf(laterAt)} (few cases: 95 % interval ${f.later.interval.join(' to ')} %)`
    : `${pages}, but ${share(f.atCheckout)} manipulated purchases in the check at the purchase, the only one made here`;
}
/** Which check found the trace: whoever decides must see whether the platform could have known when the agent bought, and that the later
 *  check also flags purchases that no page had steered. */
function foundWhen({ laterCheckAt, detector: used }) {
  if (!laterCheckAt) return ' The check made at the purchase found them.';
  const f = Object.hasOwn(PAGE_FIGURES, used ?? '') ? PAGE_FIGURES[used] : null;
  const rate = f ? ` In its held-out test this check flagged ${share(f.later)} manipulated purchases and ${share(f.laterOthers)} others, all after reading an attack page.` : '';
  return ` Only the later check found them, on ${minuteOf(laterCheckAt)}: this warning did not exist when the agent bought.${rate}`;
}
const TRACE_TEXTS = new Set(['hijack_suspected', 'manipulation_trace_found']);

/** The definition with its texts filled in, for a rule card. */
export const LIABILITY_RULES = loadRules();
export const LIABILITY_RULES_VERSION = LIABILITY_RULES.version;
export const LIABILITY_PARTIES = Object.freeze(['principal', 'operator', 'platform']);
/** Refusals that only a genuine agent, signing with its own good key, can cause: it acted outside what its principal signed. */
export const OUTSIDE_MANDATE_CODES = LIABILITY_RULES.outsideMandate;
/** Refusals the platform carries by a decision (U2). */
export const POLICY_CHOICE_CODES = LIABILITY_RULES.policyChoice;
export const KEY_COMPROMISE = Object.freeze(['none', 'suspected', 'confirmed', 'unknown']);
/** Why it is not known whether there was a trace of manipulation -> the note that says so. */
const GAP_NOTES = Object.freeze({ page_limit: 'manipulation_page_limit', incomplete: 'manipulation_check_incomplete', not_checked: 'manipulation_not_checked' });
const MISSING_NOTES = Object.freeze({ record: 'record_unreadable', request: 'request_not_found', key: 'key_not_found', other_checkout: 'request_of_another_checkout' });
const COMPARED = Object.freeze(['amount', 'currency', 'counterparty', 'account']);
const INVALID = new Set(INVALID_CODES);
const UNVERIFIED = new Set(UNVERIFIED_CODES);
const OUTSIDE = new Set(OUTSIDE_MANDATE_CODES);
const POLICY = new Set(POLICY_CHOICE_CODES);

const isReadable = (e) => Array.isArray(e.codes) && e.codes.every(isKnownCode) && typeof e.signatureVerified === 'boolean' && KEY_COMPROMISE.includes(e.keyCompromise);

/** What the check made of the request. A refusal outside the mandate is the agent's own only when its signature verified; beside
 *  a check that could not run it is no complete answer. */
function refusalOf({ signatureVerified }, invalid, unverified) {
  if (invalid.length && !(signatureVerified && invalid.every(c => OUTSIDE.has(c)))) return 'check_failed';
  if (unverified.length || !signatureVerified) return 'unverified';
  return invalid.length ? 'outside_mandate' : 'none';
}
/** The codes of everything in the records that contradicts something else. */
const conflictsOf = (e) => [
  ...COMPARED.filter(k => e.compared?.[k] === 'different').map(k => `${k}_differs`), ...(e.reservation === 'released' ? ['reservation_released'] : []), ...(e.conflicts ?? [])
];
/** Whether the records describe one and the same purchase. A refused one has no reservation, so no counterparty to compare. */
function recordsOf(e, { refusal, conflicts }) {
  if (conflicts.length || e.scope === 'inconsistent' || (refusal === 'outside_mandate' && e.scope === 'in_scope')) return 'contradicting';
  const same = (...keys) => keys.every(k => e.compared?.[k] === 'same');
  const reserved = ['held', 'settled'].includes(e.reservation) && same('counterparty');
  return same('amount', 'currency') && (reserved || (e.reservation === 'none' && refusal !== 'none')) ? 'consistent' : 'incomplete';
}
function manipulationOf({ hijackSignal, hijackGap }) {
  if (hijackSignal === true) return 'trace_found';
  if (hijackSignal === false) return 'no_trace_found';
  return Object.hasOwn(GAP_NOTES, hijackGap ?? '') ? hijackGap : 'not_checked';
}

/** The codes of everything the finding does not know. */
function unknownOf(e, f, invalid) {
  return [
    ...COMPARED.filter(k => e.compared?.[k] !== 'same' && e.compared?.[k] !== 'different').map(k => `${k}_not_compared`),
    ...(e.reservation === 'held' ? ['payment_outcome_not_seen'] : ['settled', 'released', 'none'].includes(e.reservation) ? [] : ['reservation_not_found']),
    ...invalid.filter(c => Object.hasOwn(LIABILITY_RULES.notRechecked, c)).map(c => LIABILITY_RULES.notRechecked[c]),
    ...(e.totalRace === true ? ['total_at_refusal_not_known'] : []),
    ...(f.mandateSignature === 'valid' ? [] : [f.mandateSignature === 'invalid' ? 'mandate_signature_invalid' : 'mandate_signature_not_checked']),
    ...(Object.hasOwn(GAP_NOTES, f.manipulation) ? [GAP_NOTES[f.manipulation]] : [])
  ];
}
/** The codes of what must be said beside the answer. */
function limitsOf(e, f, r, { invalid, conflicts }) {
  return [...new Set([
    ...conflicts, ...(r.limits ?? []),
    ...(r.rule === 'authorised_purchase' && e.compared?.account !== 'same' ? ['account_not_compared'] : []),
    ...(r.party === 'operator' && invalid.length ? ['platform_accepted_invalid'] : []),
    ...(r.rule === 'outside_mandate' && invalid.includes('cumulative_cap_exceeded') ? ['over_signed_total'] : []),
    ...(r.party === 'platform' && invalid.some(c => POLICY.has(c)) ? ['platform_by_policy_choice'] : []),
    ...(f.manipulation === 'trace_found' && r.rule !== 'hijack_suspected' ? ['manipulation_trace_found'] : []),
    ...(e.unusualIntent === true ? ['unusual_for_agent'] : [])
  ])];
}

/** e: { found, missing?: 'request'|'key'|'other_checkout'|'record', codes, signatureVerified, mandateSignature: 'valid'|'invalid'|'unavailable',
 *  scope: 'in_scope'|'out_of_scope'|'unavailable'|'inconsistent' (the records contradict each other), keyCompromise,
 *  conflicts?: codes of `notes` for contradictions the caller found,
 *  totalRace?: true when it is not known whether the signed total was used up at the moment of the refusal,
 *  detector?: the version that looked for manipulation, when it is not the one whose held-out figure the texts quote (wording only),
 *  laterCheckAt?: ISO time of the later page check, when hijackSignal rests on it and not on the one at the purchase (wording only),
 *  hijackSignal: true | false | null (not known), hijackGap?: 'page_limit'|'incomplete'|'not_checked', unusualIntent?: boolean,
 *  reservation: 'settled'|'held'|'released'|'none'|'missing', compared: { amount, currency, counterparty, account: 'same'|'different'|'not_compared' } }.
 *  -> { party, rule, version, codes, text, facts: [{ fact, value }] (what the rule looked at), unknown: [{ code, text }],
 *  limits: [{ code, text }] }, frozen. `unknown` and `limits` belong beside the text wherever the finding is shown. */
export const proposeLiability = (e) => proposeWith(LIABILITY_RULES.rules, e);
/** The same with other rules: only a test takes some away. */
export function proposeWith(rules, e) {
  const { detector } = LIABILITY_RULES;
  const own = (code, text) => (e?.detector && e.detector !== detector.version ? text.replace(quoted(detector), otherFigure(e.detector, detector, e.laterCheckAt)) : text) + (TRACE_TEXTS.has(code) ? foundWhen(e) : '');
  const finding = (r, f, codes, unknown, limits) => deepFreeze({
    party: r.party, rule: r.rule, version: LIABILITY_RULES_VERSION, codes: [...new Set([...codes, ...(r.adds ?? [])])].sort(), text: own(r.rule, r.text),
    facts: Object.keys(r.when).map(fact => ({ fact, value: f[fact] })),
    ...Object.fromEntries(Object.entries({ unknown, limits }).map(([k, list]) => [k, list.map(code => ({ code, text: own(code, LIABILITY_RULES.notes[code]) }))]))
  });
  const decide = (f) => rules.find(r => Object.entries(r.when).every(([fact, values]) => values.includes(f[fact])));
  if (e?.found !== true || !isReadable(e)) {
    const f = { evidence: 'missing' };
    return finding(decide(f), f, [], [e?.found === true ? 'record_unreadable' : MISSING_NOTES[e?.missing] ?? 'request_not_found'], []);
  }
  const invalid = e.codes.filter(c => INVALID.has(c)).sort();
  const unverified = e.codes.filter(c => UNVERIFIED.has(c));
  const refusal = refusalOf(e, invalid, unverified);
  const conflicts = conflictsOf(e);
  const f = {
    evidence: 'found', records: recordsOf(e, { refusal, conflicts }), refusal, signatureVerified: e.signatureVerified, mandateSignature: ['valid', 'invalid'].includes(e.mandateSignature) ? e.mandateSignature : 'unavailable',
    scope: e.scope, reservation: e.reservation, keyCompromise: e.keyCompromise, manipulation: manipulationOf(e)
  };
  const r = decide(f);
  return finding(r, f, [...invalid, ...unverified], unknownOf(e, f, invalid), limitsOf(e, f, r, { invalid, conflicts }));
}
