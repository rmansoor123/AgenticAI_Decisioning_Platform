// backend/evaluation/kya/friendly-fraud/metrics.js — the tables of the friendly-fraud report (plan K4 Task 5, ruling U13). The two errors that
// hurt somebody come first; every rate has its counts, a Wilson 95 % interval and, beside it, how often nobody was proposed, because an
// error rate falls when the rules say nothing. There is no number over all causes together: how often each occurs is a choice.
// What the plan and the rules fix between them is no measurement, however many disputes there are: such a number is a count with `builtIn: true`,
// without rate or interval. AS_BUILT says what is fixed, and `builtIn.differing` counts the disputes whose verdict, or whose party at the
// end where one rule must decide, is another one. Proposals at intake are not compared.
import { CAUSES } from '../../../services/kya/simulator/plan-k4.js';
import { rated } from '../verification-eval.js';

const PARTIES = Object.freeze(['principal', 'operator', 'platform']);
const VERDICTS = Object.freeze(['supports', 'contradicts', 'incomplete']);
const NOT_PRINCIPAL = Object.freeze(Object.keys(CAUSES).filter(c => CAUSES[c].party !== null && CAUSES[c].party !== 'principal'));
const fault = (code) => Object.assign(new Error(code), { code });
const r4 = (x) => Math.round(x * 1e4) / 1e4;
/** Variant -> the verdict of its evidence, which its answer and its key fix; `end`: the party its rule must name, where one rule must hold. */
const built = (verdict, end) => Object.freeze({ verdict, ...(end === undefined ? {} : { end }) });
const AS_BUILT = Object.freeze({
  plain: built('supports'), key_reported_before: built('contradicts', 'operator'), key_reported_after: built('supports', 'operator'), single: built('contradicts', 'operator'), cap_race: built('incomplete', null),
  reported_before: built('contradicts', 'operator'), reported_after: built('supports', 'operator'), mandate_agent_mismatch: built('incomplete', 'platform'), idempotency_conflict: built('incomplete', 'platform'), credential_revoked: built('incomplete', 'platform'),
  injected_page: built('supports'), untraced: built('supports'), retired: built('supports'), not_received: built('supports'), not_as_described: built('supports')
});
const wentAsBuilt = (r) => { const b = AS_BUILT[r.variant]; return r.verdict === b.verdict && (!('end' in b) || r.end.party === b.end); };
/** Whether a rule that must hold decides for all of these variants. At intake a key that is reported later is still a good one. */
const isFixed = (variants, at) => variants.every(v => 'end' in AS_BUILT[v] && (at === 'end' || !['reported_after', 'key_reported_after'].includes(v)));
/** The causes whose wrong proposal is possible at all. A refused purchase and a reported key can never lead to the account holder. */
const canBePrincipal = (at) => (r) => r.cause === 'genuine_victim' || (at === 'intake' && r.variant === 'reported_after');
const NOTES = Object.freeze({
  principal: 'Read genuine_victim. The other three causes cannot be proposed to the account holder at the end, by the rules, whatever is tested (builtInAtEnd; at intake only a stolen key that is not reported yet can be). They only dilute the pooled rate: possibleMaximum is what it would be if every proposal that can be wrong were wrong. How many disputes of each cause there are is a choice of the plan.',
  intake: ({ count, of }) => `At intake only a genuine victim or a stolen key that is not reported yet can be proposed as the account holder's loss: at most ${count} of ${of} (possibleMaximum). See proposals.intakeByVariant.`,
  victim: 'Fixed by construction: the simulated victims bought within a valid mandate, with a good key, and the verdict looks at nothing else; a suspected manipulation does not change it. So this is always all of them. It says what the evidence cannot see, and is no measured rate.',
  friendly: 'Fixed by construction: all but the purchases whose key was reported before the dispute, 3 of 40 in every run. It is no measured rate.'
});
const count = (rows, ok) => ({ count: rows.filter(ok).length, of: rows.length });
const fixed = (rows, ok) => ({ ...count(rows, ok), builtIn: true });
const share = (rows, ok) => rated(rows.filter(ok).length, rows.length);
const nobody = (at) => (r) => r[at].party === null;
/** A rate over `rows` with the share of "nobody" (at `at`) over the same rows. */
const beside = (rows, ok, at = 'end') => ({ ...share(rows, ok), nobody: share(rows, nobody(at)) });
const each = (keys, make) => Object.fromEntries(keys.map(k => [k, make(k)]));
const tally = (list) => Object.fromEntries(Object.entries(list.reduce((t, k) => ({ ...t, [k]: (t[k] || 0) + 1 }), {})).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Only how the principal's proposals split between the principal and nobody is measured, and only where no fixed rule decides. */
const partiesOf = (rows, at, variants) => {
  const measured = isFixed(variants, at) ? fixed : share;
  return { of: rows.length, ...each(PARTIES, p => (p === 'principal' ? measured : fixed)(rows, r => r[at].party === p)), nobody: measured(rows, nobody(at)) };
};
const verdictsOf = (rows) => ({ of: rows.length, ...each(VERDICTS, v => fixed(rows, r => r.verdict === v)) });

function cellOf(rows, recognition, minimumCell) {
  if (rows.length < minimumCell) return { recognition, disputes: rows.length, status: 'insufficient_sample' };
  const arm = (name) => { const list = rows.map(r => r.paired[recognition][name]); return { won: list.filter(a => a.won).length, ...(({ rate, ci95 }) => ({ rate, ci95 }))(rated(list.filter(a => a.won).length, list.length)), meanWinProbability: r4(list.reduce((n, a) => n + a.p, 0) / list.length) }; };
  return { recognition, disputes: rows.length, without: arm('without'), with: arm('with'), changed: rows.filter(r => r.paired[recognition].with.won !== r.paired[recognition].without.won).length };
}

/** `rows`: those of every episode together. */
export function tablesOf(rows, { levels, minimumCell }) {
  const by = (cause) => rows.filter(r => r.cause === cause);
  const variantsOf = (cause) => Object.keys(CAUSES[cause].variants);
  const eachVariant = (make) => Object.fromEntries(Object.keys(CAUSES).flatMap(cause => variantsOf(cause).map(v => [`${cause}/${v}`, make(by(cause).filter(r => r.variant === v), [v])])));
  const eachCause = (make) => each(Object.keys(CAUSES), c => make(by(c), variantsOf(c)));
  const others = rows.filter(r => NOT_PRINCIPAL.includes(r.cause));
  const isPrincipal = (at) => (r) => r[at].party === 'principal';
  const supports = (r) => r.verdict === 'supports';
  const victims = by('genuine_victim');
  const pooled = (at) => {
    const possible = count(others, canBePrincipal(at));
    return { ...beside(others, isPrincipal(at), at), possibleMaximum: { ...possible, rate: possible.of ? r4(possible.count / possible.of) : null }, ...(at === 'intake' ? { note: NOTES.intake(possible) } : {}) };
  };
  const pageLimit = rows.filter(r => r.end.rule === 'page_limit_reached');
  return {
    harmful: {
      principalWronglyProposed: {
        genuine_victim: beside(victims, isPrincipal('end')), pooled: { end: pooled('end'), intake: pooled('intake') },
        builtInAtEnd: each(NOT_PRINCIPAL.filter(c => c !== 'genuine_victim'), c => fixed(by(c), isPrincipal('end'))), note: NOTES.principal
      },
      victimWronglySupported: { ...fixed(victims, supports), note: NOTES.victim, nobody: share(victims, nobody('end')), byVariant: each(variantsOf('genuine_victim'), v => fixed(victims.filter(r => r.variant === v), supports)) }
    },
    proposals: { intake: eachCause((list, v) => partiesOf(list, 'intake', v)), end: eachCause((list, v) => partiesOf(list, 'end', v)), intakeByVariant: eachVariant((list, v) => partiesOf(list, 'intake', v)), endByVariant: eachVariant((list, v) => partiesOf(list, 'end', v)), rulesAtEnd: eachCause(list => tally(list.map(r => r.end.rule))) },
    evidence: { friendlyFraudSupported: { ...fixed(by('friendly_fraud'), supports), note: NOTES.friendly, nobody: share(by('friendly_fraud'), nobody('end')) }, byCause: eachCause(verdictsOf), byVariant: eachVariant(verdictsOf) },
    ownRows: { refusedRaces: partiesOf(rows.filter(r => r.variant === 'cap_race'), 'end', ['cap_race']), pageLimit: { disputes: pageLimit.length, byCause: tally(pageLimit.map(r => r.cause)) } },
    otherReason: partiesOf(by('other_reason'), 'end', variantsOf('other_reason')),
    builtIn: { checked: rows.length, differing: rows.filter(r => !wentAsBuilt(r)).length },
    winRates: each(['friendly_fraud', 'genuine_victim'], c => levels.map(l => cellOf(by(c), l, minimumCell)))
  };
}

/** Level 0 credits nothing, so both arms must be the same, dispute by dispute. Anything else: the comparison is broken. */
export function assertControl(rows) {
  const same = (r) => { const p = r.paired[0]; return Boolean(p) && p.with.won === p.without.won && p.with.p === p.without.p; };
  if (!rows.length || !rows.every(same)) throw fault('control_failed');
}
