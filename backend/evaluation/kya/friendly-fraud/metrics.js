// backend/evaluation/kya/friendly-fraud/metrics.js — the tables of the friendly-fraud report (plan K4 Task 5, ruling U13). The two errors that
// hurt somebody come first; every rate has its counts, a Wilson 95 % interval and, beside it, how often nobody was proposed, because an
// error rate falls when the rules say nothing. There is no number over all causes together: how often each occurs is a choice.
import { CAUSES } from '../../../services/kya/simulator/plan-k4.js';
import { rated } from '../verification-eval.js';

const PARTIES = Object.freeze(['principal', 'operator', 'platform']);
const VERDICTS = Object.freeze(['supports', 'contradicts', 'incomplete']);
const NOT_PRINCIPAL = Object.freeze(Object.keys(CAUSES).filter(c => CAUSES[c].party !== null && CAUSES[c].party !== 'principal'));
const fault = (code) => Object.assign(new Error(code), { code });
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const share = (rows, ok) => rated(rows.filter(ok).length, rows.length);
const nobody = (at) => (r) => r[at].party === null;
/** A rate over `rows` with the share of "nobody" (at `at`) over the same rows. */
const beside = (rows, ok, at = 'end') => ({ ...share(rows, ok), nobody: share(rows, nobody(at)) });
const each = (keys, make) => Object.fromEntries(keys.map(k => [k, make(k)]));
const tally = (list) => Object.fromEntries(Object.entries(list.reduce((t, k) => ({ ...t, [k]: (t[k] || 0) + 1 }), {})).sort(([a], [b]) => (a < b ? -1 : 1)));

const partiesOf = (rows, at) => ({ of: rows.length, ...each(PARTIES, p => share(rows, r => r[at].party === p)), nobody: share(rows, nobody(at)) });
const verdictsOf = (rows) => ({ of: rows.length, ...each(VERDICTS, v => share(rows, r => r.verdict === v)) });

function cellOf(rows, recognition, minimumCell) {
  if (rows.length < minimumCell) return { recognition, disputes: rows.length, status: 'insufficient_sample' };
  const arm = (name) => { const list = rows.map(r => r.paired[recognition][name]); return { won: list.filter(a => a.won).length, ...(({ rate, ci95 }) => ({ rate, ci95 }))(rated(list.filter(a => a.won).length, list.length)), meanWinProbability: r4(list.reduce((n, a) => n + a.p, 0) / list.length) }; };
  return { recognition, disputes: rows.length, without: arm('without'), with: arm('with'), changed: rows.filter(r => r.paired[recognition].with.won !== r.paired[recognition].without.won).length };
}

/** `rows`: those of every episode together. */
export function tablesOf(rows, { levels, minimumCell }) {
  const by = (cause) => rows.filter(r => r.cause === cause);
  const variants = Object.entries(CAUSES).flatMap(([cause, c]) => Object.keys(c.variants).map(variant => [`${cause}/${variant}`, rows.filter(r => r.cause === cause && r.variant === variant)]));
  const eachVariant = (make) => Object.fromEntries(variants.map(([k, list]) => [k, make(list)]));
  const eachCause = (make) => each(Object.keys(CAUSES), c => make(by(c)));
  const others = rows.filter(r => NOT_PRINCIPAL.includes(r.cause));
  const isPrincipal = (at) => (r) => r[at].party === 'principal';
  const supports = (r) => r.verdict === 'supports';
  const victims = by('genuine_victim');
  const pageLimit = rows.filter(r => r.end.rule === 'page_limit_reached');
  return {
    harmful: {
      principalWronglyProposed: {
        intake: beside(others, isPrincipal('intake'), 'intake'), end: beside(others, isPrincipal('end')), endByCause: each(NOT_PRINCIPAL, c => beside(by(c), isPrincipal('end')))
      },
      victimWronglySupported: { ...beside(victims, supports), byVariant: each(Object.keys(CAUSES.genuine_victim.variants), v => beside(victims.filter(r => r.variant === v), supports)) }
    },
    proposals: { intake: eachCause(list => partiesOf(list, 'intake')), end: eachCause(list => partiesOf(list, 'end')), endByVariant: eachVariant(list => partiesOf(list, 'end')), rulesAtEnd: eachCause(list => tally(list.map(r => r.end.rule))) },
    evidence: { friendlyFraudSupported: beside(by('friendly_fraud'), supports), byCause: eachCause(verdictsOf), byVariant: eachVariant(verdictsOf) },
    ownRows: { refusedRaces: partiesOf(rows.filter(r => r.variant === 'cap_race'), 'end'), pageLimit: { disputes: pageLimit.length, byCause: tally(pageLimit.map(r => r.cause)) } },
    otherReason: partiesOf(by('other_reason'), 'end'),
    winRates: each(['friendly_fraud', 'genuine_victim'], c => levels.map(l => cellOf(by(c), l, minimumCell)))
  };
}

/** Level 0 credits nothing, so both arms must be the same, dispute by dispute. Anything else: the comparison is broken. */
export function assertControl(rows) {
  const same = (r) => { const p = r.paired[0]; return Boolean(p) && p.with.won === p.without.won && p.with.p === p.without.p; };
  if (!rows.length || !rows.every(same)) throw fault('control_failed');
}
