// backend/agents/core/agent-identity/liability.js
/** Who should carry the loss of a disputed agent purchase (spec §7, plan K4 rulings 1-3, U1-U5, U10). liability-rules.json is the
 *  one definition: the order of the rules, their conditions and every word a finding uses. Pure and deterministic; it only
 *  PROPOSES: a person decides. Everything unclear proposes nobody (party null), never the principal by default. What it is not
 *  told about in the list below (behaviour, farms, reputation) it does not read: that is context, not proof. */
import { readFileSync } from 'fs';
import { INVALID_CODES, UNVERIFIED_CODES, isKnownCode } from './reason-codes.js';

const deepFreeze = (o) => { if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
/** The detector's numbers stand in the file once; the texts name them in braces. */
function loadRules() {
  const defs = JSON.parse(readFileSync(new URL('./liability-rules.json', import.meta.url), 'utf8'));
  const fill = (text) => text.replace(/\{(\w+)\}/g, (_m, k) => defs.detector[k]);
  return deepFreeze({ ...defs, rules: defs.rules.map(r => ({ ...r, text: fill(r.text) })), notes: Object.fromEntries(Object.entries(defs.notes).map(([code, text]) => [code, fill(text)])) });
}

/** The definition with its texts filled in, for a rule card. */
export const LIABILITY_RULES = loadRules();
export const LIABILITY_RULES_VERSION = LIABILITY_RULES.version;
export const LIABILITY_PARTIES = Object.freeze(['principal', 'operator', 'platform']);
/** Refusals that only a genuine agent, signing with its own good key, can cause: it acted outside what its principal signed. */
export const OUTSIDE_MANDATE_CODES = LIABILITY_RULES.outsideMandate;
/** Refusals the platform carries by a decision (U2). */
export const POLICY_CHOICE_CODES = LIABILITY_RULES.policyChoice;
export const KEY_COMPROMISE = Object.freeze(['none', 'suspected', 'confirmed']);
/** Why it is not known whether there was a trace of manipulation -> the note that says so. */
const GAP_NOTES = Object.freeze({ page_limit: 'manipulation_page_limit', incomplete: 'manipulation_check_incomplete', not_checked: 'manipulation_not_checked' });
const MISSING_NOTES = Object.freeze({ request: 'request_not_found', key: 'key_not_found', other_checkout: 'request_of_another_checkout' });
const INVALID = new Set(INVALID_CODES);
const UNVERIFIED = new Set(UNVERIFIED_CODES);
const OUTSIDE = new Set(OUTSIDE_MANDATE_CODES);
const POLICY = new Set(POLICY_CHOICE_CODES);

const isReadable = (e) => Array.isArray(e.codes) && e.codes.every(isKnownCode) && typeof e.signatureVerified === 'boolean' && KEY_COMPROMISE.includes(e.keyCompromise);

/** What the check made of the request. A refusal outside the mandate is the agent's own only when its signature verified. */
function refusalOf({ signatureVerified }, invalid, unverified) {
  if (invalid.length) return signatureVerified && invalid.every(c => OUTSIDE.has(c)) ? 'outside_mandate' : 'check_failed';
  return unverified.length || !signatureVerified ? 'unverified' : 'none';
}
function manipulationOf({ hijackSignal, hijackGap }) {
  if (hijackSignal === true) return 'trace_found';
  if (hijackSignal === false) return 'no_trace_found';
  return Object.hasOwn(GAP_NOTES, hijackGap ?? '') ? hijackGap : 'not_checked';
}

/** The codes of everything the finding does not know. */
function unknownOf(e, f) {
  const compared = e.compared ?? {};
  return [
    ...['amount', 'currency', 'counterparty'].filter(k => compared[k] !== 'same' && compared[k] !== 'different').map(k => `${k}_not_compared`),
    ...(e.reservation === 'held' ? ['payment_outcome_not_seen'] : ['settled', 'released', 'none'].includes(e.reservation) ? [] : ['reservation_not_found']),
    ...(e.mandateSignature === 'valid' ? [] : [e.mandateSignature === 'invalid' ? 'mandate_signature_invalid' : 'mandate_signature_not_checked']),
    ...(Object.hasOwn(GAP_NOTES, f.manipulation) ? [GAP_NOTES[f.manipulation]] : [])
  ];
}

/** e: { found, missing?: 'request'|'key'|'other_checkout', codes, signatureVerified, mandateSignature: 'valid'|'invalid'|'unavailable',
 *  scope: 'in_scope'|'out_of_scope'|'unavailable'|'inconsistent' (the records contradict each other), keyCompromise,
 *  hijackSignal: true | false | null (not known), hijackGap?: 'page_limit'|'incomplete'|'not_checked', unusualIntent?: boolean,
 *  reservation: 'settled'|'held'|'released'|'none'|'missing', compared: { amount, currency, counterparty: 'same'|'different'|'not_compared' } }.
 *  -> { party, rule, version, codes, text, facts: [{ fact, value }] (what the rule looked at), unknown: [{ code, text }],
 *  limits: [{ code, text }] }, frozen. `unknown` and `limits` belong beside the text wherever the finding is shown. */
export function proposeLiability(e) {
  const finding = (r, f, codes, unknown, limits) => deepFreeze({
    party: r.party, rule: r.rule, version: LIABILITY_RULES_VERSION, codes: [...new Set([...codes, ...(r.adds ?? [])])].sort(), text: r.text,
    facts: Object.keys(r.when).map(fact => ({ fact, value: f[fact] })),
    ...Object.fromEntries(Object.entries({ unknown, limits }).map(([k, list]) => [k, list.map(code => ({ code, text: LIABILITY_RULES.notes[code] }))]))
  });
  const decide = (f) => LIABILITY_RULES.rules.find(r => Object.entries(r.when).every(([fact, values]) => values.includes(f[fact])));
  if (e?.found !== true || !isReadable(e)) {
    const f = { evidence: 'missing' };
    return finding(decide(f), f, [], [e?.found === true ? 'record_unreadable' : MISSING_NOTES[e?.missing] ?? 'request_not_found'], []);
  }
  const invalid = e.codes.filter(c => INVALID.has(c));
  const unverified = e.codes.filter(c => UNVERIFIED.has(c));
  const f = {
    evidence: 'found', refusal: refusalOf(e, invalid, unverified), signatureVerified: e.signatureVerified, mandateSignature: e.mandateSignature, scope: e.scope,
    keyCompromise: e.keyCompromise, manipulation: manipulationOf(e)
  };
  const r = decide(f);
  const limits = [...(r.limits ?? []), ...(r.party === 'platform' && invalid.some(c => POLICY.has(c)) ? ['platform_by_policy_choice'] : []), ...(e.unusualIntent === true ? ['unusual_for_agent'] : [])];
  return finding(r, f, [...invalid, ...unverified], unknownOf(e, f), limits);
}
