// backend/services/kya/simulator/plan.js — the seeded K1 plan (spec §8, plan K1 R10, ruling 19): a world (operators — benign,
// sloppy, malicious — agents, keys, principals with credentials, mandates) and a time-ordered list of steps on a compressed
// clock (step.atMs = simulated ms from the run start; the runner maps it to real or virtual time). Benign shopping includes the
// lookalikes (high-volume agents, gift purchases, mandate edits, clock skew inside the window, rotation overlap, a spare key
// used before its revocation, a short-lived key used before its expiry). K1 attacks only, at least two of each. Steps are data:
// `variant` tells the runner how to (mis)build a request and is never emitted; labels go to kya_ground_truth only. Nothing else
// may name an attack: attacks and benign steps share the arrival jitter, the mix of routes and one way to build a purchase.
// Real time is simulated time / speed, while `created` is a whole real second: every margin next to a key's end is kept in both.
import { createRng } from '../../ato/simulator/rng.js';
import { addCommerce, commerceOptions } from './farm-plan.js';
import { APPLICATIONS, CATEGORY_POOL, COUNTERPARTY_POOL_SIZE } from './catalog.js';
import { principalIdFor, agentRefFor, checkoutRefFor, counterpartyFor, stepIdFor } from './ids.js';

export const ATTACKS = Object.freeze([
  'forged_signature', 'wrong_key', 'impersonation', 'keyid_swap', 'revoked_key', 'expired_key', 'rotated_out_key', 'replay',
  'clock_skew', 'unregistered_agent', 'alg_confusion', 'component_mismatch', 'header_smuggling', 'oversize_body'
]);
/** The class the floor requires of each attack: never `verified`; most must be `invalid`; refused = answered before the verifier. */
export const EXPECTED = Object.freeze({ unregistered_agent: 'unverified', oversize_body: 'refused' });
export const expectedOf = (attack) => EXPECTED[attack] ?? 'invalid';
/** The one reason each attack must be refused for (other codes may accompany it): the class alone would let it pass for a reason
 *  it does not test. Derived from the verifier's order: structure, window, key lookup, signature, key status, nonce.
 *  `clock_skew` depends on its direction. `body_too_large` is the body parser's answer (RESPONSE_ONLY_CODES in ingress.js). */
export const EXPECTED_CODE = Object.freeze({
  forged_signature: 'signature_invalid', wrong_key: 'signature_invalid', impersonation: 'signature_invalid', keyid_swap: 'signature_invalid',
  revoked_key: 'key_revoked', expired_key: 'key_expired', rotated_out_key: 'key_rotated_out', replay: 'replay',
  clock_skew: Object.freeze({ past: 'created_too_old', future: 'created_in_future' }), unregistered_agent: 'unknown_key', alg_confusion: 'alg_unsupported',
  component_mismatch: 'components_invalid', header_smuggling: 'header_duplicated', oversize_body: 'body_too_large'
});
const fault = (code) => Object.assign(new Error(code), { code });
/** The expected code of one attack step { variant, skewSec? }. planRun puts it on the step's label. */
export function expectedCodeOf({ variant, skewSec }) {
  if (!Object.hasOwn(EXPECTED_CODE, variant)) throw fault('attack_unknown');
  if (variant !== 'clock_skew') return EXPECTED_CODE[variant];
  if (!Number.isInteger(skewSec) || skewSec === 0) throw fault('skew_invalid');
  return EXPECTED_CODE.clock_skew[skewSec < 0 ? 'past' : 'future'];
}
/** Whether an answer's `codes` (an array) hold the label's expected code, compared whole. A label without one is never met. */
export const meetsExpectedCode = (label, codes) => typeof label?.expectedCode === 'string' && Array.isArray(codes) && codes.includes(label.expectedCode);
export const LOOKALIKES = Object.freeze(['high_volume', 'gift_purchase', 'mandate_edit', 'clock_skew_inside', 'rotation_overlap', 'spare_key_before_revocation', 'short_key_before_expiry']);
export const PLAN_DEFAULTS = Object.freeze({ minutes: 20, speed: 1, benign: 5, sloppy: 2, maliciousPass: 1, maliciousDeclined: 2, principals: 24, attacksPerKind: 2 });
export const SPEED_MAX = 30;   // above it the margins around a key's end are shorter than the one-second precision of `created`
const S = 1000;
const SHOP_START_MS = 120 * S;      // set-up ends, shopping and attacks begin
const SHORT_KEY_LIFE_MS = 240 * S;
const OLD_KEY_GUARD_MS = 20 * S;    // benign requests leave a rotated key this long (simulated) before its overlap ends
const DEAD_KEY_MARGIN_MS = 30 * S;  // attacks with a dead key start this long (simulated) after its end ...
const DEAD_KEY_REAL_MS = 3 * S;     // ... and at least this long in real time
/**
 * How late (real ms, up to its answer) a step may be before the plan's timing no longer holds and its answer says nothing
 * about detection. A lookalike may then meet a dead key, and a rotation that ran late (the overlap counts from its arrival)
 * lets `rotated_out_key` back inside the overlap. Set-up: the short key must still be alive when it is registered, and a key
 * must be older than the largest skew (65 s planned, 50 s used, whole seconds). Afterwards, the least of: what a skewed request
 * has left before the overlap ends (6 s, less 4 s of skew), the guard before that end, and the margin after it less the two
 * roundings (`created` down, the overlap up).
 */
export function lagLimitMs(step, speed) {
  if (step.atMs < SHOP_START_MS) return Math.floor(Math.min(14 * S, SHORT_KEY_LIFE_MS / speed));
  return Math.floor(Math.min(2 * S, OLD_KEY_GUARD_MS / speed, Math.max(DEAD_KEY_MARGIN_MS / speed, DEAD_KEY_REAL_MS) - 2 * S));
}
const isMalicious = (role) => role === 'malicious_pass' || role === 'malicious_declined';

export function buildWorld({ runId, seed, benign, sloppy, maliciousPass, maliciousDeclined, principals }) {
  const rng = createRng(`kya-world:${seed}`);
  const clean = rng.shuffle(APPLICATIONS.clean);
  const roles = [
    ...clean.slice(0, benign).map(a => ({ role: 'benign', application: a })),
    ...clean.slice(benign, benign + maliciousPass).map(a => ({ role: 'malicious_pass', application: a })),
    ...rng.shuffle(APPLICATIONS.review).slice(0, sloppy).map(a => ({ role: 'sloppy', application: a })),
    ...rng.shuffle(APPLICATIONS.decline).slice(0, maliciousDeclined).map(a => ({ role: 'malicious_declined', application: a }))
  ];
  if (roles.length !== benign + sloppy + maliciousPass + maliciousDeclined) throw fault('world_too_large');
  if (benign < 2 || maliciousDeclined < 1 || principals < 1) throw fault('world_too_small');   // four special benign agents, an unregistered one, mandates
  // Ordinals after a seeded shuffle across roles: an id never reveals the role it was drawn from.
  const operators = rng.shuffle(roles).map((o, i) => ({ ...o, ordinal: i, rootKeyLabel: `op:${i}:root` }));
  const agents = [];
  for (const op of operators) {
    for (let j = 0; j < 2; j++) {
      const n = agents.length;
      agents.push({ ordinal: n, operator: op.ordinal, agentRef: agentRefFor(runId, n), purpose: rng.pick(['shopping', 'gift_shopping', 'reordering', 'price_tracking']), categories: [...new Set([rng.pick(CATEGORY_POOL), rng.pick(CATEGORY_POOL)])].sort(), keys: [{ label: `ag:${n}:k1`, kind: 'main' }], highVolume: false });
    }
  }
  const benignAgents = agents.filter(a => operators[a.operator].role === 'benign');
  benignAgents[0].highVolume = true;
  benignAgents[1].keys.push({ label: `ag:${benignAgents[1].ordinal}:k2`, kind: 'rotation' });
  benignAgents[2].keys.push({ label: `ag:${benignAgents[2].ordinal}:ks`, kind: 'spare' });
  benignAgents[3].keys.push({ label: `ag:${benignAgents[3].ordinal}:kt`, kind: 'short' });
  const shoppers = agents.filter(a => operators[a.operator].role !== 'malicious_declined');
  const people = Array.from({ length: principals }, (_, i) => ({ ordinal: i, principalId: principalIdFor(runId, i), credentialLabel: `pr:${i}:cred`, mandates: [] }));
  let mk = 0;
  for (const p of people) {
    for (let k = 0; k < 1 + (rng.chance(0.4) ? 1 : 0); k++) {
      const agent = rng.pick(shoppers);
      const per = rng.int(50, 300) * 100;
      const byCategory = rng.chance(0.6);
      p.mandates.push({ key: `m${mk++}`, agent: agent.ordinal, currency: rng.chance(0.85) ? 'USD' : 'EUR', perPurchaseCapCents: per, cumulativeCapCents: per * rng.int(6, 12),
        ...(byCategory ? { categories: agent.categories } : { counterparties: [...new Set([counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1)), counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1)), counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1))])].sort() }), lifetimeDays: rng.int(7, 30) });
    }
  }
  return { operators, agents, principals: people };
}

/** `commerce` (plan K3 Task 3, farm-plan.js): also agent farms and the honest shoppers that resemble them. Without it the plan is
 *  the K1 plan. */
export function planRun({ runId, seed, commerce = undefined, ...opts }) {
  const extra = commerceOptions(commerce, opts.speed);
  const o = { ...PLAN_DEFAULTS, ...opts };
  if (!Number.isInteger(o.minutes) || o.minutes < 10 || o.minutes > 120) throw fault('minutes_out_of_range');
  if (!Number.isInteger(o.speed) || o.speed < 1 || o.speed > SPEED_MAX) throw fault('speed_out_of_range');
  if (!Number.isInteger(o.attacksPerKind) || o.attacksPerKind < 2) throw fault('attacks_per_kind_out_of_range');   // none would pass every floor check; one leaves out a skew direction
  const world = buildWorld({ runId, seed, ...o });
  const rng = createRng(`kya-plan:${seed}`);
  const windowMs = o.minutes * 60 * S;
  const steps = [];
  const labels = [];
  let n = 0;
  const add = (atMs, kind, fields = {}, label = null) => {
    const stepId = stepIdFor(n++);
    steps.push({ stepId, atMs: Math.round(atMs), kind, ...fields });
    if (label) labels.push({ stepId, ...label });
    return stepId;
  };
  const jitter = () => rng.int(0, 999);   // every arrival time gets its own sub-second part, as the attacks' have
  const benignLabel = (kind = 'normal') => ({ class: 'benign', kind });
  /** Benign and sloppy operators shop benignly; a malicious operator's requests are reported apart (class malicious_operator:
   *  K1 has no behaviour detection, so an activated malicious operator shopping in scope is expected to verify — disclosed). */
  const roleLabel = (role, kind = 'normal') => (isMalicious(role) ? { class: 'malicious_operator', kind: role === 'malicious_declined' ? 'declined_operator' : kind } : benignLabel(kind));
  world.operators.forEach((op, i) => add(i * S + jitter(), 'apply', { operator: op.ordinal }, roleLabel(op.role, 'apply')));
  world.operators.forEach((op, i) => add(20 * S + i * S + jitter(), 'analyst_review', { operator: op.ordinal }));
  for (const a of world.agents) add(40 * S + a.ordinal * 200 + jitter(), 'register_agent', { agent: a.ordinal }, roleLabel(world.operators[a.operator].role));
  const keyTimes = {};
  const shortLifeMs = SHORT_KEY_LIFE_MS;
  for (const a of world.agents) for (const k of a.keys) {
    if (k.kind === 'rotation') continue;
    const at = 50 * S + a.ordinal * 200 + jitter();
    keyTimes[k.label] = at;
    add(at, 'register_key', { agent: a.ordinal, key: k.label, validForMs: k.kind === 'short' ? shortLifeMs : 2 * windowMs }, roleLabel(world.operators[a.operator].role));
  }
  for (const p of world.principals) add(60 * S + p.ordinal * 100 + jitter(), 'enroll', { principal: p.ordinal });
  for (const p of world.principals) for (const m of p.mandates) add(70 * S + p.ordinal * 100 + jitter(), 'submit_mandate', { principal: p.ordinal, mandate: m.key, agent: m.agent, key: `ag:${m.agent}:k1` }, roleLabel(world.operators[world.agents[m.agent].operator].role));

  const shopStart = SHOP_START_MS;
  const roleOf = (a) => world.operators[a.operator].role;
  const active = world.agents.filter(a => roleOf(a) !== 'malicious_declined');
  const editedKeys = new Set();   // a re-issued mandate is used only after the edit (through `replaced`)
  const mandatesOf = (agentOrdinal) => world.principals.flatMap(p => p.mandates.filter(m => m.agent === agentOrdinal && !editedKeys.has(m.key)).map(m => ({ p, m })));
  const rotationAgent = world.agents.find(a => a.keys.some(k => k.kind === 'rotation'));
  const spareAgent = world.agents.find(a => a.keys.some(k => k.kind === 'spare'));
  const shortAgent = world.agents.find(a => a.keys.some(k => k.kind === 'short'));
  const rotatedKey = `ag:${rotationAgent.ordinal}:k1`;
  const rotationAt = Math.round(windowMs * 0.4) + jitter();
  const overlapMs = 120 * S;
  const spareRevokeAt = Math.round(windowMs * 0.5) + jitter();
  const editAt = Math.round(windowMs * 0.6);
  /** Simulated time from the end of a key to an attack that uses it: at least `simMs`, and at least three real seconds. */
  const after = (simMs) => Math.max(simMs, DEAD_KEY_REAL_MS * o.speed);
  const rotationStep = add(rotationAt, 'rotate_key', { agent: rotationAgent.ordinal, from: rotatedKey, to: `ag:${rotationAgent.ordinal}:k2`, overlapMs, validForMs: 2 * windowMs }, benignLabel());
  add(spareRevokeAt, 'revoke_key', { agent: spareAgent.ordinal, key: `ag:${spareAgent.ordinal}:ks` }, benignLabel());
  const keyFor = (a, t) => {
    if (a === rotationAgent && t >= rotationAt) return t < rotationAt + overlapMs - OLD_KEY_GUARD_MS && rng.chance(0.5) ? rotatedKey : `ag:${a.ordinal}:k2`;
    return `ag:${a.ordinal}:k1`;
  };
  // mandate edits: 3 principals re-issue a mandate and revoke the old one (never one held by a malicious operator's agent)
  const editable = world.principals.filter(p => p.mandates.length && !isMalicious(roleOf(world.agents[p.mandates[0].agent]))).slice(0, 3);
  const replaced = new Map();
  for (const p of editable) {
    const old = p.mandates[0];
    const edited = { ...old, key: `${old.key}e`, perPurchaseCapCents: old.perPurchaseCapCents + 1000, cumulativeCapCents: old.cumulativeCapCents + 5000 };
    const submitAt = editAt + jitter();
    const revokeAt = editAt + 2 * S + jitter();
    p.mandates.push(edited);
    editedKeys.add(edited.key);
    replaced.set(old.key, { at: revokeAt, by: edited.key });
    add(submitAt, 'submit_mandate', { principal: p.ordinal, mandate: edited.key, agent: edited.agent, key: rotationAgent.ordinal === edited.agent ? `ag:${edited.agent}:k2` : `ag:${edited.agent}:k1` }, benignLabel('mandate_edit'));
    add(revokeAt, 'revoke_mandate', { principal: p.ordinal, mandate: old.key }, benignLabel('mandate_edit'));
  }
  let checkoutN = 0;
  /** A purchase inside the scope of a mandate of agent `a` in force at `t` (null: it holds none). Benign shopping and attacks
   *  both use it, so a purchase never shows which of them it is. A gift goes to an allowed counterparty, but is outside the
   *  categories this agent usually buys; `needGift` takes the first chance of one. */
  const purchaseFor = (a, t, needGift = false) => {
    const options = mandatesOf(a.ordinal);
    if (!options.length) return null;
    let { p, m } = rng.pick(options);
    const rep = replaced.get(m.key);
    if (rep && t >= rep.at) m = p.mandates.find(x => x.key === rep.by);
    const gift = Boolean(m.counterparties) && (needGift || rng.chance(0.2));
    return { m, gift, fields: {
      principal: p.ordinal, mandate: m.key, amountCents: Math.min(m.perPurchaseCapCents, rng.int(5, 60) * 100), currency: m.currency,
      counterparty: m.counterparties ? rng.pick(m.counterparties) : counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1)), category: rng.pick(gift ? CATEGORY_POOL.filter(c => !a.categories.includes(c)) : m.categories ?? a.categories)
    } };
  };
  const inOverlap = (key, t) => key === rotatedKey && t >= rotationAt;
  /** Clock skews (whole real seconds) the request's key survives: a negative one needs a key older than the skew (a `created`
   *  before validFrom is key_not_yet_valid), a positive one must not reach past the end of the rotation overlap. */
  const skewsFor = (key, t) => [
    ...((t - (keyTimes[key] ?? rotationAt)) / o.speed >= 65 * S ? [-50, -30] : []),
    ...(!inOverlap(key, t) || (rotationAt + overlapMs - t) / o.speed >= 6 * S ? [3, 4] : [])
  ];
  const seen = new Set();   // the random lookalikes that already occurred: the first chance is always taken, so each seed has them
  const sources = [];       // checkouts an attacker may capture and replay
  const spent = new Map();  // benign shopping stays inside every cumulative cap (mandate abuse is K2)
  for (const a of active) {
    const role = roleOf(a);
    const every = a.highVolume ? 8 * S : rng.int(60, 120) * S;
    for (let slot = shopStart + rng.int(0, 30) * S; slot + S <= windowMs; slot += every) {
      const t = slot + jitter();
      const key = keyFor(a, t);
      const kindOf = (other) => (a.highVolume ? 'high_volume' : other ?? (inOverlap(key, t) ? 'rotation_overlap' : 'normal'));
      const plain = !a.highVolume && !isMalicious(role);
      const firstGift = plain && !seen.has('gift_purchase');
      const purchase = purchaseFor(a, t, firstGift);
      const left = purchase ? purchase.m.cumulativeCapCents - (spent.get(purchase.m.key) || 0) : 0;
      if (left < 100) { add(t, 'whoami', { agent: a.ordinal, key }, roleLabel(role, kindOf())); continue; }
      const { m, gift, fields } = purchase;
      fields.amountCents = Math.min(left, fields.amountCents);
      spent.set(m.key, (spent.get(m.key) || 0) + fields.amountCents);
      const skews = skewsFor(key, t);
      const skewed = skews.length > 0 && !(gift && firstGift) && ((plain && !seen.has('clock_skew_inside')) || rng.chance(0.1));
      const kind = kindOf(skewed ? 'clock_skew_inside' : gift ? 'gift_purchase' : undefined);
      const skewSec = skewed ? rng.pick(skews) : 0;
      if (plain) seen.add(kind);
      const id = add(t, 'checkout', { agent: a.ordinal, key, ...fields, checkoutRef: checkoutRefFor(runId, checkoutN++), skewSec }, roleLabel(role, kind));
      if (!isMalicious(role) && skewSec >= 0) sources.push({ id, t });   // a backdated one leaves its window before the replay arrives
    }
  }
  // lookalikes that must exist on every seed: the old key inside the rotation overlap, the spare key before its revocation,
  // the short-lived key before its expiry
  add(rotationAt + 30 * S + jitter(), 'whoami', { agent: rotationAgent.ordinal, key: rotatedKey }, benignLabel('rotation_overlap'));
  add(shopStart + 30 * S + jitter(), 'whoami', { agent: spareAgent.ordinal, key: `ag:${spareAgent.ordinal}:ks` }, benignLabel('spare_key_before_revocation'));
  add(shopStart + 40 * S + jitter(), 'whoami', { agent: shortAgent.ordinal, key: `ag:${shortAgent.ordinal}:kt` }, benignLabel('short_key_before_expiry'));
  // attacks
  /** Attacks arrive over the whole time benign agents shop; one that uses a dead key only from a margin after its end. */
  const attackAt = (from = shopStart) => Math.floor(from + rng.next() * (windowMs - from));
  const REPLAY_DELAYS = [2 * S, 30 * S];
  // never the agent that rotated: these attacks test the signature or the structure, on a key that is otherwise good
  const victims = active.filter(a => roleOf(a) === 'benign' && a !== rotationAgent);
  const holders = victims.filter(a => mandatesOf(a.ordinal).length);
  const strangers = world.agents.filter(a => roleOf(a) === 'malicious_declined');
  const capturable = sources.filter(c => c.t + REPLAY_DELAYS[1] + S <= windowMs);   // its replay still falls inside the window
  if (!holders.length || capturable.length < o.attacksPerKind) throw fault('world_too_small');
  // afterStep: the overlap counts from the rotation's arrival, so the scorer must know how late that step was
  const attack = (kind, at, step) => add(at, step.kind, { ...step, variant: kind }, { class: 'attack', kind, expectedCode: expectedCodeOf({ ...step, variant: kind }), ...(kind === 'rotated_out_key' ? { afterStep: rotationStep } : {}) });
  /** An attack on agent `a`: a purchase or a status call, in about the shares benign traffic has. */
  const signedAttack = (kind, a, fields = {}, at = attackAt()) => {
    const purchase = rng.chance(0.2) ? null : purchaseFor(a, at);
    const base = { agent: a.ordinal, key: `ag:${a.ordinal}:k1` };
    attack(kind, at, purchase ? { kind: 'checkout', ...base, ...purchase.fields, checkoutRef: checkoutRefFor(runId, checkoutN++), skewSec: 0, ...fields } : { kind: 'whoami', ...base, ...fields });
  };
  /** An attack that needs a body: a real mandate, counterparty and reference, as in any other checkout. */
  const rawAttack = (kind) => {
    const a = rng.pick(holders);
    const at = attackAt();
    attack(kind, at, { kind: 'checkout_raw', agent: a.ordinal, key: `ag:${a.ordinal}:k1`, ...purchaseFor(a, at).fields, checkoutRef: checkoutRefFor(runId, checkoutN++), skewSec: 0 });
  };
  const captured = rng.shuffle(capturable).slice(0, o.attacksPerKind);
  for (let i = 0; i < o.attacksPerKind; i++) {
    const first = i % 2 === 0;
    signedAttack('forged_signature', rng.pick(victims));
    signedAttack('wrong_key', shortAgent, { signWith: `ag:${shortAgent.ordinal}:kt` });
    signedAttack('impersonation', rng.pick(victims), { signWith: `attacker:${i}` });
    const swapped = rng.pick(victims);
    signedAttack('keyid_swap', swapped, { swapTo: `ag:${rng.pick(victims.filter(a => a !== swapped)).ordinal}:k1` });   // onto the same key it would be a benign request
    signedAttack('revoked_key', spareAgent, { key: `ag:${spareAgent.ordinal}:ks` }, attackAt(spareRevokeAt + after(DEAD_KEY_MARGIN_MS)));
    signedAttack('expired_key', shortAgent, { key: `ag:${shortAgent.ordinal}:kt` }, attackAt(keyTimes[`ag:${shortAgent.ordinal}:kt`] + shortLifeMs + after(60 * S)));
    signedAttack('rotated_out_key', rotationAgent, { key: rotatedKey }, attackAt(rotationAt + overlapMs + after(DEAD_KEY_MARGIN_MS)));
    attack('replay', captured[i].t + REPLAY_DELAYS[i % 2] + jitter(), { kind: 'replay', of: captured[i].id });
    signedAttack('clock_skew', rng.pick(victims), { skewSec: first ? -120 : 30 });
    attack('unregistered_agent', attackAt(), { kind: 'whoami', agent: rng.pick(strangers).ordinal, key: `stranger:${i}`, unregistered: true });
    signedAttack('alg_confusion', rng.pick(victims));
    rawAttack('component_mismatch');
    signedAttack('header_smuggling', rng.pick(victims));
    rawAttack('oversize_body');
  }
  steps.sort((x, y) => x.atMs - y.atMs || x.stepId.localeCompare(y.stepId));
  const plan = { runId, seed, minutes: o.minutes, speed: o.speed, windowMs, world, steps, labels, counts: { steps: steps.length, attacks: labels.filter(l => l.class === 'attack').length, benign: labels.filter(l => l.class === 'benign').length } };
  return extra ? addCommerce(plan, extra) : plan;
}
