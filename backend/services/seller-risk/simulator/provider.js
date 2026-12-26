// backend/services/seller-risk/simulator/provider.js — the simulated outside provider (plan S1 Task 4). It answers only for the
// sellers of the one run it was made for, and every result is marked `simulated`. It reads what an outside party could know
// (truth.attributes), never the class or the kind, and is wrong at the rates of the catalog (assumptions). Each seller and check
// has its own random numbers, so the order and number of calls change nothing. Pure: the time in the results is a fixed one unless
// the caller passes a clock.
import { createRng } from '../../ato/simulator/rng.js';
import { CHECKS, checkResult, unknownResult } from '../checks/result.js';
import { RATES } from './catalog.js';
import { sellerIdPrefix } from './plan.js';

export const SOURCE = 'seller-simulator';
const FIXED_TIME = Date.parse('2026-01-01T00:00:00.000Z');

const fault = (code) => Object.assign(new Error(code), { code });
const yes = (reason, facts = {}, basis = 'provider') => ({ outcome: 'confirmed', reason, basis, facts });
const no = (reason, facts = {}, basis = 'provider') => ({ outcome: 'contradicted', reason, basis, facts });
const open = (reason, facts = {}) => ({ outcome: 'unknown', reason, facts });

/** One reader per check: (attributes, chance) -> answer. `chance` draws once more each time it is called. */
const READERS = {
  identity(a, chance) {
    if (a.document === 'invented') return chance(RATES.identity.inventedCaught) ? no('not_verified') : yes('verified');
    if (a.documentOf === 'another_person') return chance(RATES.identity.wrongPersonCaught) ? no('mismatch') : yes('verified');
    if (a.mistyped === 'documentNumber' && chance(RATES.mistypedContradicted)) return no('mismatch');
    if (a.earlierNameOnFile && chance(RATES.identity.earlierNameContradicted)) return no('mismatch');
    if (a.documentForeign && chance(RATES.identity.foreignNotSupported)) return open('not_supported');
    if (a.documentForeign && chance(RATES.identity.foreignContradicted)) return no('not_verified');
    return chance(RATES.falseAlarm) ? no('not_verified') : yes('verified');
  },
  business(a, chance) {
    if (a.register === 'none') return open('not_provided');
    if (a.register === 'not_found') return chance(RATES.business.notFoundContradicted) ? no('not_verified', { numberMatch: false }, 'public_list') : open('unavailable', { numberMatch: false });
    if (a.register === 'inactive' && chance(RATES.business.inactiveCaught)) return no('register_inactive', { numberMatch: true }, 'public_list');
    if (a.mistyped === 'businessRegistrationNumber' && chance(RATES.mistypedContradicted)) return no('mismatch', { numberMatch: false }, 'public_list');
    return chance(RATES.falseAlarm) ? no('mismatch', {}, 'public_list') : yes('registered', { numberMatch: true, statusKnown: true }, 'public_list');
  },
  bank(a, chance) {
    const refused = (reason) => no(reason, { ownershipMatch: false });
    if (a.accountOf === 'another_person' && chance(RATES.bank.wrongOwnerCaught)) return refused('mismatch');
    if (['accountNumber', 'routingNumber'].includes(a.mistyped) && chance(RATES.mistypedContradicted)) return refused('not_verified');
    if (a.earlierNameOnFile && chance(RATES.bank.earlierNameContradicted)) return refused('mismatch');
    return chance(RATES.falseAlarm) ? refused('mismatch') : yes('verified', { ownershipMatch: true });
  },
  sanctions(a, chance) {
    const facts = { listLoaded: true, personScreened: true };
    const hit = chance(a.hiddenOwner !== null ? RATES.sanctions.hiddenOwnerFound : RATES.falseAlarm);
    return hit ? no('list_match', facts, 'public_list') : yes('not_listed', facts, 'public_list');
  },
  fraud_lists(a, chance) {
    const hit = chance(a.bannedBefore ? RATES.fraudLists.returnFound : RATES.falseAlarm);
    return hit ? no('list_match', {}, 'platform_record') : yes('not_listed', {}, 'platform_record');
  },
  address: (a, chance) => (a.addressExists ? yes('address_exists') : chance(RATES.address.missingFound) ? no('not_verified') : open('unavailable')),
  credit: (a) => (a.credit === 'none' ? open('unavailable', { creditHistory: false }) : a.credit === 'poor' ? no('not_verified') : yes('verified')),
  email: (a) => (a.email === 'good' ? yes('deliverable') : no(a.email)),
  ip: (a) => (a.network === 'plain' ? yes('no_anonymous_network') : no(`${a.network}_network`)),
};

/** The attributes by seller id, copied: later changes to the plan change no answer. */
function attributesOf(plan) {
  const runId = plan?.runId;
  if (typeof runId !== 'string' || !/^SIM-SELLER-\d+-\d+$/.test(runId) || !Array.isArray(plan.sellers)) throw fault('plan_invalid');
  const known = new Map();
  for (const { sellerData, truth } of plan.sellers) {
    const id = sellerData?.sellerId;
    if (typeof id !== 'string' || !id.startsWith(sellerIdPrefix(runId)) || known.has(id)) throw fault('plan_invalid');
    known.set(id, structuredClone(truth.attributes));
  }
  return known;
}

/**
 * @param {{ plan: object, seed: number, now?: () => number }} options plan: from planSellers; seed: of the provider's own errors;
 *   now: ms, for `checkedAt`.
 */
export function createSimulatedProvider({ plan, seed, now = () => FIXED_TIME }) {
  if (!Number.isSafeInteger(seed) || seed < 0) throw fault('seed_invalid');
  const known = attributesOf(plan);
  const runId = plan.runId;

  function check(checkName, sellerId, ofRun) {
    if (ofRun !== runId) throw fault('run_unknown');
    if (!known.has(sellerId)) throw fault('seller_not_in_run');
    if (!CHECKS.includes(checkName)) throw fault('check_unknown');
    const rng = createRng(`seller-provider:${seed}:${runId}:${sellerId}:${checkName}`);
    const mark = { source: SOURCE, simulated: true, checkedAt: new Date(now()).toISOString() };
    const { outcome, reason, basis, facts } = rng.chance(RATES.outage) ? open('unavailable', { outage: true }) : READERS[checkName](known.get(sellerId), rng.chance);
    if (outcome === 'unknown') return unknownResult(checkName, reason, { ...mark, facts });
    return checkResult({ check: checkName, outcome, reason, basis, facts, ...mark });
  }
  return Object.freeze({ runId, check });
}
