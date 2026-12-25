// backend/services/kya/simulator/commerce-world.js — the world of a commerce plan (plan K3 Task 3): operators and their agents,
// shoppers, and what they pay with, buy from and ship to. Everything is made by the same functions for a farm and for an honest
// group, from the same pools, and gets its ordinal only at the end, after a seeded shuffle over all of them (numberAll), so no
// id says who uses it. An instrument has a hidden state, `works`, which only the simulated issuer reads. Nothing here reads a
// rule, a threshold or a feature of the detection side, and nothing here may: the data must not be fitted to the rule.
import { APPLICATIONS, CATEGORY_POOL, COUNTERPARTY_POOL_SIZE } from './catalog.js';
import { agentRefFor, counterpartyFor, principalIdFor, promoCodeFor } from './ids.js';

/** Ground truth only, like COMMERCE_LOOKALIKES. No entry of ATTACKS: a farm's requests are signed, in scope and verify. */
export const FARM_KINDS = Object.freeze(['farm_card_testing', 'farm_scalping', 'farm_promo_abuse', 'farm_reselling']);
/** Honest groups that resemble a farm: by volume, by shared instruments, devices or destinations, by one shop or one code. */
export const COMMERCE_LOOKALIKES = Object.freeze([
  'busy_agent', 'household', 'office', 'gift_buying', 'public_promo', 'launch_day', 'office_group_order', 'shared_kiosk',
  'resale_household', 'office_launch', 'earlier_customer'
]);
/** `farms`: per kind. `background`: ordinary checkouts; null fills up to `checkouts`, with at least `ordinaryMin`. */
export const COMMERCE_DEFAULTS = Object.freeze({
  farms: 2, background: null, checkouts: 600, ordinaryMin: 60,
  lookalikes: Object.freeze({
    busy_agent: 2, household: 8, office: 3, gift_buying: 10, public_promo: 1, launch_day: 1, office_group_order: 2, shared_kiosk: 1,
    resale_household: 1, office_launch: 1, earlier_customer: 2
  })
});
export const COMMERCE_SPAN_MS = 48 * 3600 * 1000;
export const COMMERCE_OPERATORS = Object.freeze({ malicious: 4, benign: 5 });
export const PURPOSES = Object.freeze(['shopping', 'gift_shopping', 'reordering', 'price_tracking']);
/** Cents. The ranges overlap, and every kind of group draws from them in shares of its own. */
export const AMOUNT_RANGES = Object.freeze({ small: [80, 900], everyday: [500, 8000], high: [6000, 45000] });
/** Goods that sell on easily, and the rest. */
export const RESALE_CATEGORIES = Object.freeze(['electronics', 'tickets']);
export const OTHER_CATEGORIES = Object.freeze([...CATEGORY_POOL.filter(c => !RESALE_CATEGORIES.includes(c)), 'digital_goods', 'gift_cards']);
/** Issuer ranges of the synthetic table of Payments, with their country (a test compares them). */
export const ISSUER_RANGES = Object.freeze([
  ['990001', 'US'], ['990002', 'US'], ['990003', 'US'], ['990004', 'US'], ['990005', 'GB'], ['990006', 'GB'],
  ['990008', 'DE'], ['990009', 'DE'], ['990011', 'FR'], ['990012', 'FR'], ['990013', 'CA'], ['990015', 'NL']
]);
/** Any instrument may be expired, blocked or mistyped. */
const FAILING_SHARE = 0.05;
const PUBLIC_CODES = 4;
/** Codes an operator's own customers have: a newsletter, an employer, a friend. */
const OPERATOR_CODES = [1, 3];
/** People who hold a card from another country, and members of a group who live in another one than the rest. */
const FOREIGN_CARD_SHARE = 0.035;
const ABROAD_SHARE = 0.03;

const fault = (code) => Object.assign(new Error(code), { code });

/** Makes the world's people and things; numberAll() then gives them their ordinals. */
export function createCommerceWorld({ rng, plan, malicious }) {
  const { runId } = plan;
  const made = { people: [], instruments: [], devices: [], destinations: [], codes: [] };
  const keep = (list, thing) => { list.push(thing); return thing; };
  const issuerRange = () => rng.pick(ISSUER_RANGES);

  const destination = (country = issuerRange()[1]) => keep(made.destinations, { country });
  /** `country`: where it goes online, which is what an address lookup says of its purchases. */
  const device = (country) => keep(made.devices, { country });
  /** `billing`: the address the issuer knows. `failing`: how many of such instruments do not work. */
  const instrument = ({ billing, range = null, failing = FAILING_SHARE }) => {
    const [bin] = range ?? rng.pick(ISSUER_RANGES.filter(([, country]) => country === billing.country));
    return keep(made.instruments, { bin, works: !rng.chance(failing), billing });
  };
  /** `country`: where the group lives; absent: anywhere. */
  const person = (country) => {
    const home = destination(country === undefined || rng.chance(ABROAD_SHARE) ? undefined : country);
    const card = () => instrument({ billing: rng.chance(FOREIGN_CARD_SHARE) ? destination() : home });
    return keep(made.people, { home, device: device(home.country), instrument: card(), card });
  };
  const code = () => keep(made.codes, {});
  const publicCodes = Array.from({ length: PUBLIC_CODES }, code);
  const shop = () => counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1));

  // ---- operators: companies the plan does not have yet, whatever KYB will say of them
  const taken = new Set(plan.world.operators.map(o => o.application));
  const free = rng.shuffle([...APPLICATIONS.clean, ...APPLICATIONS.review].filter(a => !taken.has(a)));
  const roles = [...Array(malicious ? COMMERCE_OPERATORS.malicious : 0).fill('commerce_malicious'), ...Array(COMMERCE_OPERATORS.benign).fill('commerce_benign')];
  if (free.length < roles.length) throw fault('world_too_large');
  const operators = rng.shuffle(roles).map((role, i) => {
    const ordinal = plan.world.operators.length + i;
    return { role, application: free[i], ordinal, rootKeyLabel: `op:${ordinal}:root` };
  });
  const agents = [];
  const codesOf = new Map(operators.map(o => [o, Array.from({ length: rng.int(...OPERATOR_CODES) }, code)]));
  const agentOf = (operator) => keep(agents, { operator: operator.ordinal, purpose: rng.pick(PURPOSES), categories: rng.shuffle([...RESALE_CATEGORIES, ...OTHER_CATEGORIES]).slice(0, rng.int(2, 5)).sort() });
  for (const o of operators) for (let j = rng.int(2, 3); j > 0; j--) agentOf(o);

  /** Gives everything its ordinal. After it nothing may be added. -> what the plan's world gains */
  function numberAll() {
    const number = (list, from = 0) => rng.shuffle(list).map((thing, i) => Object.assign(thing, { ordinal: from + i }));
    number(agents, plan.world.agents.length);
    number(made.people, plan.world.principals.length);
    number(made.codes).forEach((c) => { c.value = promoCodeFor(runId, c.ordinal); });
    number(made.devices);
    const destinations = number(made.destinations);
    const instruments = number(made.instruments);
    const inOrder = (list) => [...list].sort((a, b) => a.ordinal - b.ordinal);
    return {
      operators,
      agents: inOrder(agents).map(({ ordinal, operator, purpose, categories }) => ({ ordinal, operator, agentRef: agentRefFor(runId, ordinal), purpose, categories, keys: [{ label: `ag:${ordinal}:k1`, kind: 'main' }], highVolume: false })),
      principals: inOrder(made.people).map(({ ordinal, home, accountDays }) => ({ ordinal, principalId: principalIdFor(runId, ordinal), credentialLabel: `pr:${ordinal}:cred`, home: home.country, accountDays, mandates: [] })),
      infrastructure: {
        instruments: instruments.map(({ bin, works, billing }) => ({ bin, works, billing: billing.ordinal, billingCountry: billing.country })),
        devices: inOrder(made.devices).map(({ country }) => ({ country })), destinations: destinations.map(({ country }) => ({ country }))
      }
    };
  }
  return { operators, agents, agentOf, person, instrument, device, destination, code, codesOf, publicCodes, shop, issuerRange, numberAll };
}
