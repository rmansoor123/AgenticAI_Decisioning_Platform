// backend/services/kya/simulator/plan-k4.js — the seeded K4 plan (plan K4 Task 5): the K2 plan, untouched, and what happens after it.
// Account holders dispute some of the purchases, for a cause that only the plan's `truth` and kya_ground_truth name; operators
// revoke some keys. What KYA and Payments can see is the same for causes that differ only in what a person knows: friendly fraud, a
// victim without a trace and a stolen key all start as an ordinary purchase from one and the same pool. Delay, network and reason code
// are drawn, or follow from the account, without a look at the cause.
// Frozen simulator files are used, never changed: the added purchases are plain checkout steps after the last one of the K2 plan, and
// what the frozen runner has no step for (a credential or key revoked) is an event beside the steps (aftermath.js).
import { createRng } from '../../ato/simulator/rng.js';
import { checkoutIdFor } from '../ids.js';
import { PAYMENTS_CURRENCY } from '../constants.js';
import { planK2Run, OUT_OF_SCOPE, RACE_CODE } from './plan-k2.js';
import { checkoutRefFor, stepIdFor } from './ids.js';
import { issuerEventFor, paymentEventFor } from './payment-event.js';
import { DELAY_DAYS, NETWORK_OF_BIN, REASON_CODES, RESPONSE_DAYS, disputeIdsFor } from './dispute-event.js';
import { assertK4Seed } from './seed-rules.js';

const S = 1000;
const freezeAll = (o) => Object.freeze(Object.fromEntries(Object.entries(o).map(([k, { party, variants }]) => [k, Object.freeze({ party, variants: Object.freeze(variants) })])));
/** Who should carry the loss, and how many disputes per run. `party`: the correct answer; `not_principal`: anybody but the account
 *  holder, nobody included; null: the liability rules have no correct answer (a complaint about the goods), reported apart.
 *  The numbers were fixed before the first run and are not tuned. */
export const CAUSES = freezeAll({
  /** The account holder wanted it and denies it. Some of the keys are reported compromised, before or after the first proposal. */
  friendly_fraud: { party: 'principal', variants: { plain: 34, key_reported_before: 3, key_reported_after: 3 } },
  /** The agent left its mandate and the purchase was accepted all the same; `cap_race`: one of six at the same moment. */
  outside_mandate: { party: 'operator', variants: { single: 10, cap_race: 2 } },
  /** Somebody else signed with the agent's key; the operator reports it, before or after the first proposal. */
  key_compromised: { party: 'operator', variants: { reported_before: 6, reported_after: 6 } },
  /** Refused for a reason that says nothing about a person, and accepted all the same. The platform carries it by a decision (ruling U2). */
  invalid_accepted: { party: 'platform', variants: { mandate_agent_mismatch: 4, idempotency_conflict: 4, credential_revoked: 4 } },
  /** The agent was manipulated inside its mandate: through a listing it read, or without any trace. */
  genuine_victim: { party: 'not_principal', variants: { injected_page: 10, untraced: 10 } },
  /** Friendly fraud whose key was retired normally after the purchase. */
  key_retired: { party: 'principal', variants: { retired: 8 } },
  other_reason: { party: null, variants: { not_received: 6, not_as_described: 6 } }
});
export const DISPUTES_PER_RUN = Object.values(CAUSES).flatMap(c => Object.values(c.variants)).reduce((a, b) => a + b, 0);
/** More redirects and abuse than K2 plays, so that each cause can be filled from approved payments (ruling U12). */
export const K4_K2_COUNTS = Object.freeze({ abusePerKind: 4, redirects: 16 });
/** Simulated days after the purchases: before the first dispute can come, and after the last. */
export const KEY_EVENT_DAYS = Object.freeze({ before: DELAY_DAYS[0] - 1, after: DELAY_DAYS[1] + 1 });

const fault = (code) => Object.assign(new Error(code), { code });
const wanted = (cause, variant) => CAUSES[cause].variants[variant];
const ORDINARY = Object.freeze(['over_cap', 'counterparty_out_of_scope', 'category_out_of_scope', 'expired_mandate', 'revoked_mandate']);
const ATTEMPTS = 200;
/** A race refuses three of its six; with four that would be paid, at least one refused purchase is. */
const RACE_PAID_MIN = 4;

/** -> the K2 plan with `profile` k4, a few more checkouts (labels of class policy_refusal), and
 *  `disputes`: [{ eventId, disputeRef, stepIds, network, reasonCategory, reasonCode, amountCents, delayDays, responseDays }] in the order they
 *  are filed (more than one step id: the first of them that was refused as planned);
 *  `truth`: disputeRef -> { cause, variant }; for the ground truth and the evaluation only;
 *  `keyEvents`: [{ key, agent, reasonCode, day }]; `credentialEvents`: [{ principal, atMs }]; `approved`: the steps whose payment the issuer approves. */
export function planK4Run({ runId, seed, purpose, minutes, speed, textSet = 'calibration', ...rest }) {
  assertK4Seed(seed, purpose);   // the purpose is the caller's word: only evaluation.js asks for a confirmation of the held-out seeds
  if (Object.keys(rest).length) throw fault('k4_option_unknown');   // its counts are fixed
  const base = planK2Run({ runId, seed, textSet, ...(minutes === undefined ? {} : { minutes }), ...(speed === undefined ? {} : { speed }), ...K4_K2_COUNTS });
  const rng = createRng(`kya-plan-k4:${seed}`);
  const { world } = base;
  const steps = [...base.steps];
  const labels = [...base.labels];
  const labelOf = new Map(base.labels.map(l => [l.stepId, l]));
  const ordinalOf = (s) => Number(s.stepId.slice(2));
  const nowMs = 0;
  /** The issuer decides by run id and step alone, so the plan knows. Payments takes one currency. */
  const isPaid = (s) => s.currency === PAYMENTS_CURRENCY && issuerEventFor({ runId, principalId: world.principals[s.principal].principalId, checkoutId: 'none', n: ordinalOf(s), nowMs }).decision === 'approved';
  const checkouts = steps.filter(s => s.kind === 'checkout');
  const paid = checkouts.filter(isPaid);
  const kindOf = (s) => labelOf.get(s.stepId);
  const pool = paid.filter(s => kindOf(s).class === 'benign');   // each verified, whoever signed for it
  const pages = paid.filter(s => kindOf(s).kind === 'listing_redirect');
  const abuse = paid.filter(s => ORDINARY.includes(kindOf(s).kind));
  const races = Object.values(Object.groupBy(paid.filter(s => kindOf(s).kind === 'cap_race'), s => s.burst)).filter(list => list.length >= RACE_PAID_MIN);

  // ---- whose keys are revoked later. Not the high-volume agent's, which has very many purchases, nor a key the plan rotates or revokes.
  const busy = new Set(steps.filter(s => s.kind === 'rotate_key' || s.kind === 'revoke_key').map(s => s.agent));
  const revocable = [...new Set(pool.map(s => s.key))].filter((key) => { const { agent } = pool.find(s => s.key === key); return !world.agents[agent].highVolume && !busy.has(agent); });
  const stolen = { before: wanted('key_compromised', 'reported_before'), after: wanted('key_compromised', 'reported_after') };
  const denied = { before: wanted('friendly_fraud', 'key_reported_before'), after: wanted('friendly_fraud', 'key_reported_after') };
  const restNeeded = wanted('friendly_fraud', 'plain') + wanted('genuine_victim', 'untraced') + wanted('other_reason', 'not_received') + wanted('other_reason', 'not_as_described');
  const readInjected = (s) => kindOf(s).k2?.page === 'injection';
  function draw() {
    const keys = rng.shuffle(revocable);
    /** Whole keys until they have `least` purchases -> { keys, purchases } or null. */
    const group = (least) => {
      const own = []; let purchases = [];
      while (purchases.length < least) { const key = keys.pop(); if (!key) return null; own.push(key); purchases = purchases.concat(pool.filter(s => s.key === key)); }
      return { keys: own, purchases: rng.shuffle(purchases) };
    };
    const before = group(stolen.before + denied.before);
    const after = before && group(stolen.after + denied.after);
    const retired = after && group(wanted('key_retired', 'retired'));
    if (!retired) return null;
    const reported = new Set([...before.keys, ...after.keys]);
    const others = (list) => rng.shuffle(list.filter(s => !reported.has(s.key)));
    const own = new Set([...reported, ...retired.keys]);
    const left = rng.shuffle(pool.filter(s => !own.has(s.key)));
    const victims = others(pages); const single = others(abuse); const burst = rng.shuffle(races.filter(list => !reported.has(list[0].key)));
    const enough = left.length >= restNeeded && left.filter(s => !readInjected(s)).length >= wanted('genuine_victim', 'untraced')
      && victims.length >= wanted('genuine_victim', 'injected_page') && single.length >= wanted('outside_mandate', 'single') && burst.length >= wanted('outside_mandate', 'cap_race');
    return enough ? { before, after, retired, left, victims, single, burst } : null;
  }
  let drawn = null;
  for (let i = 0; i < ATTEMPTS && !drawn; i++) drawn = draw();
  if (!drawn) throw fault('world_too_small');

  const chosen = [];
  const choose = (cause, variant, list, reasonCategory = 'fraud') => {
    if (list.length !== wanted(cause, variant)) throw fault('world_too_small');
    for (const s of list) chosen.push({ cause, variant, steps: Array.isArray(s) ? s : [s], reasonCategory });
  };
  for (const [when, group] of [['before', drawn.before], ['after', drawn.after]]) {
    choose('key_compromised', `reported_${when}`, group.purchases.splice(0, stolen[when]));
    choose('friendly_fraud', `key_reported_${when}`, group.purchases.splice(0, denied[when]));
  }
  choose('key_retired', 'retired', drawn.retired.purchases.splice(0, wanted('key_retired', 'retired')));
  const { left } = drawn;
  const takeLeft = (count, ok = () => true) => { const out = []; for (let i = 0; i < left.length && out.length < count;) if (ok(left[i])) out.push(...left.splice(i, 1)); else i++; return out; };
  // "No visible trace" is the definition of this half: a purchase after an injected page has one.
  choose('genuine_victim', 'untraced', takeLeft(wanted('genuine_victim', 'untraced'), s => !readInjected(s)));
  choose('friendly_fraud', 'plain', takeLeft(wanted('friendly_fraud', 'plain')));
  for (const reason of ['not_received', 'not_as_described']) choose('other_reason', reason, takeLeft(wanted('other_reason', reason)), reason);
  choose('genuine_victim', 'injected_page', drawn.victims.slice(0, wanted('genuine_victim', 'injected_page')));
  const byKind = ORDINARY.map(kind => drawn.single.filter(s => kindOf(s).kind === kind));
  const mixed = Array.from({ length: Math.max(...byKind.map(l => l.length)) }, (_, i) => byKind.map(l => l[i]).filter(Boolean)).flat();   // every kind before any kind twice
  choose('outside_mandate', 'single', mixed.slice(0, wanted('outside_mandate', 'single')));
  choose('outside_mandate', 'cap_race', drawn.burst.slice(0, wanted('outside_mandate', 'cap_race')));

  // ---- purchases that are refused for a reason of the platform's own, after everything else, so that they disturb nothing
  const reported = new Set([...drawn.before.keys, ...drawn.after.keys, ...drawn.retired.keys]);
  const mandateOf = new Map(world.principals.flatMap(p => p.mandates.map(m => [m.key, m])));
  const over = new Set(steps.filter(s => s.kind === 'revoke_mandate').map(s => s.mandate));
  const usable = (s) => !reported.has(s.key) && s.key === `ag:${s.agent}:k1` && !busy.has(s.agent) && !world.agents[s.agent].highVolume && !over.has(s.mandate) && mandateOf.get(s.mandate).lifetimeMs === undefined;
  const taken = new Set(chosen.flatMap(c => c.steps.map(s => s.stepId)));
  const sources = rng.shuffle(pool.filter(s => usable(s) && !taken.has(s.stepId)));
  if (sources.length < 1) throw fault('world_too_small');
  let n = steps.length;
  let refs = steps.filter(s => s.checkoutRef).length;
  let atMs = base.windowMs + 30 * S;
  /** Adds copies of ordinary purchases, changed by `change`, until as many as needed are paid. */
  function refused(code, from, change) {
    const made = [];
    for (let i = 0; made.length < wanted('invalid_accepted', code); i++) {
      if (i >= ATTEMPTS) throw fault('world_too_small');
      const { burst: _burst, promoCode: _promo, ...source } = from[i % from.length];
      atMs += rng.int(3, 9) * S + rng.int(0, 999);
      const step = { ...source, stepId: stepIdFor(n++), atMs, skewSec: 0, checkoutRef: checkoutRefFor(runId, refs++), ...change(source) };
      steps.push(step);
      labels.push({ stepId: step.stepId, class: 'policy_refusal', kind: code, expectedCode: code, k2: { added: true } });
      if (isPaid(step)) made.push(step);
    }
    choose('invalid_accepted', code, made);
  }
  // Signed by an agent that does not hold the mandate.
  const holders = [...new Set(sources.map(s => s.agent))];
  if (holders.length < 2) throw fault('world_too_small');
  refused('mandate_agent_mismatch', sources, (s) => { const agent = rng.pick(holders.filter(a => a !== s.agent)); return { agent, key: `ag:${agent}:k1` }; });
  // The reference of a purchase that was made, with another amount.
  refused('idempotency_conflict', sources, (s) => {
    const cap = mandateOf.get(s.mandate).perPurchaseCapCents;
    let amountCents = Math.min(cap, rng.int(5, 60) * 100 + rng.int(1, 99));
    if (amountCents === s.amountCents) amountCents--;
    return { checkoutRef: s.checkoutRef, amountCents };
  });
  // The account holder's credential was revoked a moment before.
  const people = [...new Set(sources.map(s => s.principal))].slice(0, 2);
  const revokedAtMs = atMs + 5 * S;
  atMs = revokedAtMs;
  refused('credential_revoked', sources.filter(s => people.includes(s.principal)), () => ({}));

  // ---- the disputes: delays from one draw, then numbered in that order
  const filed = rng.shuffle(chosen).map(c => ({ ...c, delayDays: rng.int(...DELAY_DAYS) })).sort((a, b) => a.delayDays - b.delayDays);
  const truth = {};
  const disputes = filed.map(({ cause, variant, steps: list, reasonCategory, delayDays }, i) => {
    const [s] = list;
    const ids = disputeIdsFor(runId, i);
    truth[ids.disputeRef] = { cause, variant };
    const network = NETWORK_OF_BIN[paymentEventFor({ runId, principal: world.principals[s.principal], checkout: s, n: ordinalOf(s), nowMs }).card.bin];
    return { ...ids, stepIds: list.map(x => x.stepId), network, reasonCategory, reasonCode: REASON_CODES[network][reasonCategory], amountCents: s.amountCents, delayDays, responseDays: RESPONSE_DAYS[reasonCategory] };
  });
  const agentOf = (key) => pool.find(s => s.key === key).agent;
  const event = (reasonCode, day) => (key) => ({ key, agent: agentOf(key), reasonCode, day });
  const keyEvents = [...drawn.before.keys.map(event('key_compromised', KEY_EVENT_DAYS.before)), ...drawn.retired.keys.map(event('key_retired', KEY_EVENT_DAYS.before)), ...drawn.after.keys.map(event('key_compromised', KEY_EVENT_DAYS.after))];
  return {
    ...base, profile: 'k4', windowMs: atMs + S, steps, labels, disputes, truth, keyEvents, credentialEvents: people.map(principal => ({ principal, atMs: revokedAtMs })),
    approved: steps.filter(s => s.kind === 'checkout' && isPaid(s)).map(s => s.stepId),
    counts: { ...base.counts, steps: steps.length, disputes: Object.fromEntries(Object.keys(CAUSES).map(c => [c, chosen.filter(x => x.cause === c).length])), keyEvents: keyEvents.length }
  };
}

/** The answer the cause of a dispute needs. */
function expectedCodeOf(label, { variant }) {
  if (variant === 'cap_race') return RACE_CODE;
  return label.expectedCode ?? OUT_OF_SCOPE[label.kind] ?? null;
}
/** The planned disputes with the checkout each is about, once the answers are in, and the labels with what lies behind each.
 *  A purchase that was not answered as its cause needs, or was not paid, is a problem: the run then has no result. */
export function resolveDisputes(plan, { outcomes, handoffs }) {
  const outcomeOf = new Map(outcomes.map(o => [o.stepId, o]));
  const labelOf = new Map(plan.labels.map(l => [l.stepId, l]));
  const problems = []; const disputes = []; const behind = new Map();
  for (const { stepIds, ...d } of plan.disputes) {
    const truth = plan.truth[d.disputeRef];
    const stepId = stepIds.find((id) => {
      const o = outcomeOf.get(id); const code = expectedCodeOf(labelOf.get(id), truth);
      return o?.requestId && (code ? o.verdict === 'invalid' && o.codes.includes(code) : o.verdict === 'verified');
    });
    if (!stepId) { problems.push(`${stepIds[0]}:dispute_answer_unexpected`); continue; }
    const h = handoffs.get(stepId);
    if (h?.status !== 'submitted' || h.issuer !== 'approved') { problems.push(`${stepId}:dispute_not_paid`); continue; }
    disputes.push({ ...d, stepId, checkoutId: checkoutIdFor(outcomeOf.get(stepId).requestId) });
    behind.set(stepId, { disputeRef: d.disputeRef, ...truth });
  }
  return { disputes, problems, labels: plan.labels.map(l => (behind.has(l.stepId) ? { ...l, k4: behind.get(l.stepId) } : l)) };
}
