// backend/evaluation/seller-risk/score.js — the tables of the baseline (plan S1 Task 5). Pure. `truths` and `results` have one entry
// per seller in the same order. Every share carries its counts and a Wilson 95 % interval.
import { rated } from '../kya/verification-eval.js';
import { FRAUD_KINDS, LOOKALIKE_KINDS } from '../../services/seller-risk/simulator/catalog.js';

const count = (list, test) => list.filter(test).length;
const groupBy = (list, key) => { const m = new Map(); for (const x of list) m.set(key(x), [...(m.get(key(x)) ?? []), x]); return m; };

/** The two sellers of a returning_banned pair are different cases: nothing can be known about the earlier one. */
export const kindOf = (truth) => (truth.kind !== 'returning_banned' ? truth.kind : truth.attributes.bannedBefore ? 'returning_banned_later' : 'returning_banned_earlier');
export const KINDS = Object.freeze([...FRAUD_KINDS.flatMap(k => (k === 'returning_banned' ? ['returning_banned_earlier', 'returning_banned_later'] : [k])), ...LOOKALIKE_KINDS, 'ordinary']);

function sharesOf(rows) {
  const share = (action) => rated(count(rows, r => r.result.action === action), rows.length);
  return { sellers: rows.length, approved: share('APPROVE'), toPerson: share('REVIEW'), rejected: share('REJECT') };
}

export function decisionTable(truths, results) {
  if (truths.length !== results.length) throw new Error('truths and results differ in length');
  const rows = truths.map((truth, i) => ({ truth, result: results[i] }));
  const kinds = groupBy(rows, r => kindOf(r.truth));
  const countries = groupBy(rows.filter(r => r.truth.class === 'honest'), r => r.truth.country);
  return {
    byClass: Object.fromEntries(['fraud', 'honest'].map(c => [c, sharesOf(rows.filter(r => r.truth.class === c))])),
    byKind: Object.fromEntries(KINDS.filter(k => kinds.has(k)).map(k => [k, sharesOf(kinds.get(k))])),
    honestNotApprovedByCountry: Object.fromEntries([...countries].sort(([a], [b]) => (a < b ? -1 : 1)).map(([c, list]) => [c, rated(count(list, r => r.result.action !== 'APPROVE'), list.length)])),
  };
}

/** What the present approvals rest on, and what the seller's match with itself did. */
export function presentDetails(results) {
  const approved = results.filter(r => r.action === 'APPROVE');
  const doubtful = (list) => list.some(x => ['invented', 'format_only'].includes(x));
  const of = (test) => rated(count(approved, test), approved.length);
  const changes = groupBy(results.filter(r => r.withoutSelf !== r.action), r => `${r.withoutSelf} -> ${r.action}`);
  const points = results.map(r => r.modelPoints);
  return {
    plansChosen: Object.fromEntries([...groupBy(results, r => r.intensity)].map(([k, list]) => [k, list.length])),
    riskModelPoints: { lowest: Math.min(...points), highest: Math.max(...points) },
    approvals: {
      restOnInventedOrFormatOnly: of(r => doubtful(r.restsOn)),
      riskLoweredByInventedOrFormatOnly: of(r => doubtful(r.loweredBy)),
      notApprovedWithoutThem: of(r => r.withoutDoubtful !== 'APPROVE'),
      byBasis: Object.fromEntries(['invented', 'format_only', 'untrained_model', 'claim', 'looked_up'].map(b => [b, of(r => r.restsOn.includes(b))])),
    },
    selfMatch: {
      changed: rated(count(results, r => r.withoutSelf !== r.action), results.length),
      withoutItToWithIt: Object.fromEntries([...changes].map(([k, list]) => [k, list.length])),
      approvedWithoutIt: rated(count(results, r => r.withoutSelf === 'APPROVE'), results.length),
    },
  };
}

/** `runs`: for each repetition the actions of all sellers. */
export function spreadOf(truths, runs) {
  const approvedIn = (cls) => {
    const counts = runs.map(actions => count(actions, (a, i) => a === 'APPROVE' && truths[i].class === cls));
    return { min: Math.min(...counts), max: Math.max(...counts), mean: counts.reduce((a, b) => a + b, 0) / counts.length, of: count(truths, t => t.class === cls) };
  };
  return {
    repetitions: runs.length, approved: { fraud: approvedIn('fraud'), honest: approvedIn('honest') },
    decisionChanges: rated(count(truths, (_, i) => runs.some(r => r[i] !== runs[0][i])), truths.length),
  };
}

/** Approvals by what the seller states, side by side: { present_<plan>: { fraud|honest: { statesNothing, statesVerified } } }. */
export const approvalsSideBySide = (present) => Object.fromEntries(Object.entries(present).map(([plan, by]) => [`present_${plan}`,
  Object.fromEntries(['fraud', 'honest'].map(c => [c, Object.fromEntries(Object.entries(by).map(([states, t]) => [states, t.byClass[c].approved]))]))]));

/** Which checks were missing or contradicted, for an honest decision. */
export function honestDetails(results) {
  const tally = (field) => Object.fromEntries([...groupBy(results.flatMap(r => r[field]), c => c)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([c, l]) => [c, rated(l.length, results.length)]));
  return { missing: tally('missing'), contradicted: tally('contradicted') };
}

/** Without a provider the assessment also notes other sellers with the same e-mail, phone or tax number: how often, by kind. A note only. */
export function duplicatesNoted(truths, results) {
  const kinds = groupBy(truths.map((t, i) => ({ kind: kindOf(t), noted: results[i].duplicateFound })), r => r.kind);
  return Object.fromEntries(KINDS.filter(k => kinds.has(k)).map(k => [k, rated(count(kinds.get(k), r => r.noted), kinds.get(k).length)]));
}
