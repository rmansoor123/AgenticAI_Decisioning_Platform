// backend/evaluation/kya/farm-metrics.js — what the calibration, the held-out evaluation and the benchmark of agent-farm detection
// count (plan K3 Task 7). Pure: `episodes` are those of farm-episode.js, one per seed; the result holds counts, rates and codes, and
// no key or id of a person, an operator or a farm.
//  * Every rate is { count, of, rate, ci95 }. The interval is a bootstrap over the seeds, because checkouts of one seed share a world:
//    with six seeds it is rough. Nothing measured is null, never 0 or 1. A count of 0 has 0 to 0
//    as its interval whatever is drawn, so the exact upper bound stands beside it as `upper95`.
//  * Farms are judged by their members (ruling S23), as in farm-dev.js: right when at least 80 % of everybody a farm ever named belong to one
//    malicious group.
//  * A checkout is raised when the farm index or the model would have turned its `allow` into a step-up at that moment. Live nothing
//    is raised yet: the policy is in shadow and K3 only records.
//  * Rows of the K2 plan under the commerce plan (kind `base`) are in no rate and reported apart.
import { createRng } from '../../services/ato/simulator/rng.js';
import { blendDecision } from '../../services/kya/model/decision.js';
import { COMMERCE_LOOKALIKES, FARM_KINDS } from '../../services/kya/simulator/commerce-world.js';
import { KYA_BENCHMARK } from './benchmark-config.js';
import { judge } from './farm-dev.js';

const BASE = 'base';
const ACTIONS = Object.freeze(['refuse', 'review', 'stepup', 'allow']);
export const OPERATOR_CLASSES = Object.freeze(['benign', 'malicious_farm_only', 'malicious_farm_and_honest', 'benign_base', 'sloppy', 'malicious_base']);
const NO_GREY = 1.0001;
const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const usd = (cents) => Math.round(cents) / 100;
const sum = (list, f = x => x) => list.reduce((n, x) => n + f(x), 0);
const tally = (values) => { const out = {}; for (const v of values) out[v] = (out[v] ?? 0) + 1; return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1))); };
const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);

// ---- rates
/** `n` seeds -> (statistic) -> [low, high] of it over the same resamples of the seeds every time, or null. `statistic`: the numbers of the drawn
 *  seeds, some of them more than once -> a number, or null when there is nothing to measure. */
export function resampler(n, { samples, key } = KYA_BENCHMARK.bootstrap) {
  if (n < 2) return () => null;
  const rng = createRng(`${key}:${n}`);
  const drawn = Array.from({ length: samples }, () => Array.from({ length: n }, () => rng.int(0, n - 1)));
  return (statistic) => {
    const values = drawn.map(statistic).filter(v => v !== null).sort((a, b) => a - b);
    return values.length ? [r4(quantile(values, 0.025)), r4(quantile(values, 0.975))] : null;
  };
}
/** `n` seeds -> ([[count, of] per seed]) -> the interval of count / of. */
export function intervals(n, bootstrap) {
  const over = resampler(n, bootstrap);
  return counts => over((seeds) => {
    let count = 0; let of = 0;
    for (const i of seeds) { count += counts[i][0]; of += counts[i][1]; }
    return of > 0 ? count / of : null;
  });
}
/** The largest rate at which 0 of `n` independent cases still happens in 5 % of all tries: 0 of 30 allows 0.095. */
const upperOfNone = (n) => r4(1 - 0.05 ** (1 / n));
/** `positive`, `negative`: how many scores of each side at each distinct score, ascending -> { auc, averagePrecision }, or null without both
 *  sides. AUC: Mann-Whitney, ties count one half. Average precision: from the highest score, tied ones together, as scikit-learn. */
function rankMeasures(positive, negative) {
  let below = 0; let pairs = 0; let p = 0;
  for (let i = 0; i < positive.length; i++) { pairs += positive[i] * (below + negative[i] / 2); below += negative[i]; p += positive[i]; }
  if (!p || !below) return null;
  let hits = 0; let seen = 0; let area = 0;
  for (let i = positive.length - 1; i >= 0; i--) {
    hits += positive[i]; seen += positive[i] + negative[i];
    if (positive[i]) area += (positive[i] / p) * (hits / seen);
  }
  return { auc: pairs / (p * below), averagePrecision: area };
}
/** `sides`: per seed [positive scores, negative scores] -> both measures as { value, ci95 }. `over`: of resampler. */
export function rankingOf(sides, over) {
  const levels = [...new Set(sides.flat(2))].sort((a, b) => a - b);
  const at = new Map(levels.map((v, i) => [v, i]));
  const counted = sides.map(side => side.map((scores) => { const n = new Float64Array(levels.length); for (const v of scores) n[at.get(v)]++; return n; }));
  const of = (seeds) => {
    const total = [new Float64Array(levels.length), new Float64Array(levels.length)];
    for (const s of seeds) for (const k of [0, 1]) for (let i = 0; i < levels.length; i++) total[k][i] += counted[s][k][i];
    return rankMeasures(...total);
  };
  const value = of(sides.keys());
  return Object.fromEntries(['auc', 'averagePrecision'].map(m => [m, { value: r4(value?.[m]), ci95: over(seeds => of(seeds)?.[m] ?? null) }]));
}
const noInterval = () => null;
export const aucOf = (positive, negative) => rankingOf([[positive, negative]], noInterval).auc.value;
export const averagePrecisionOf = (positive, negative) => rankingOf([[positive, negative]], noInterval).averagePrecision.value;
/** The trainer's band rule (kya_train.py, pick_grey) on the scores of honest checkouts and of the lookalikes among them. */
export function pickGrey(honest, lookalikes, { from, lookalikesMax, honestMax } = KYA_BENCHMARK.band) {
  const share = (scores, t) => scores.filter(s => s >= t).length / scores.length;
  for (let step = Math.round(from * 10000); step <= 10000; step++) {
    const t = step / 10000;
    if (share(honest, t) <= honestMax && share(lookalikes, t) <= lookalikesMax) return t;
  }
  return NO_GREY;
}

// ---- one seed
/** The farms of a run, judged, with the minutes from the group's first purchase to the tick that first named one of its people. */
function judgedOf(run) {
  const labelled = run.checkouts.filter(c => c.observed).map(c => ({ row: { principalKey: c.principalKey, ts: c.ts }, kind: c.kind, groupId: c.groupId }));
  const { groups, farms } = judge(labelled, run.farms);
  farms.forEach((f, i) => {
    if (!f.right) return;
    const { namedAt, members } = run.farms[i];
    const own = (g) => [...g.members].filter(m => members.has(m));
    const group = groups.filter(g => g.farm).sort((a, b) => own(b).length - own(a).length)[0];
    group.minutes = Math.min(group.minutes ?? Infinity, (Math.min(...own(group).map(m => namedAt.get(m))) - group.firstMs) / 60000);
  });
  return { groups, farms };
}
/** Every checkout with what the configuration makes of it: `action`, `byFarm`, `byModel` (each alone would have raised it) and `raised`. */
function decided(run, setup) {
  return run.checkouts.map((c) => {
    const farm = setup.farm && c.farm ? { status: 'ACTIVE' } : null;
    const model = setup.model && c.band ? { status: 'ok', band: c.band } : null;
    const of = (evidence) => blendDecision({ base: c.base, mode: 'block', ...evidence });
    const all = of({ farm, model });
    return { ...c, action: all.action, raised: all.raised, byFarm: of({ farm }).raised, byModel: of({ model }).raised };
  });
}
const isFarm = (c) => c.y === 1;
const isHonest = (c) => c.y === 0;
const isLookalike = (c) => COMMERCE_LOOKALIKES.includes(c.kind);
/** The share of a kind's confirmations that fail. `upper`: every farm buyer is an impostor, as in P4. `lower`: only card testing uses stolen
 *  cards; the buyers of the other kinds pass like the owner of a card. */
const FAILS = Object.freeze({
  upper: () => KYA_BENCHMARK.confirmation.impostorFails,
  lower: (kind) => (KYA_BENCHMARK.confirmation.ownCardKinds.includes(kind) ? KYA_BENCHMARK.confirmation.ownerFails : KYA_BENCHMARK.confirmation.impostorFails)
});
/** Of the money of farms, what the actions stop. */
const stoppedCents = (rows, fails) => sum(rows.filter(c => isFarm(c) && c.approved), c => (c.action === 'refuse' ? c.cents : c.action === 'stepup' ? c.cents * fails(c.kind) : 0));

// ---- the parts of a report. `seeds`: [{ seed, run, rows, groups, farms }]
function farmPart(seeds, rated) {
  const commerce = (s) => s.farms.filter(f => f.kind !== BASE);
  const malicious = (s, kind = null) => s.groups.filter(g => g.farm && (kind === null || g.kind === kind));
  const recall = (kind) => rated(s => [malicious(s, kind).filter(g => g.found).length, malicious(s, kind).length]);
  const wrong = seeds.flatMap(commerce).filter(f => !f.right);
  const honestKind = (f) => Object.entries(f.kinds).filter(([k]) => !FARM_KINDS.includes(k)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? 'several_farms';
  const minutesOf = (kind) => {
    const all = seeds.flatMap(s => malicious(s, kind)).filter(g => g.found).map(g => Math.round(g.minutes)).sort((a, b) => a - b);
    return { n: all.length, p50: quantile(all, 0.5), p90: quantile(all, 0.9), max: all.at(-1) ?? null };
  };
  return {
    precision: rated(s => [commerce(s).filter(f => f.right).length, commerce(s).length]), recall: recall(null),
    wrong: { false: tally(wrong.filter(f => f.farmMembers === 0).map(honestKind)), mixed: tally(wrong.filter(f => f.farmMembers > 0).map(honestKind)) },
    minutesToDetection: minutesOf(null),
    perKind: Object.fromEntries(FARM_KINDS.map(kind => [kind, { recall: recall(kind), people: rated(s => [sum(malicious(s, kind), g => g.named), sum(malicious(s, kind), g => g.members.size)]), minutesToDetection: minutesOf(kind) }])),
    members: { precision: rated(s => [sum(commerce(s), f => f.farmMembers), sum(commerce(s), f => f.size)]), recall: rated(s => [sum(malicious(s), g => g.named), sum(malicious(s), g => g.members.size)]) },
    stored: sum(seeds, s => s.run.campaigns)
  };
}

function lookalikePart(seeds, rated, setup) {
  const honestGroups = (s, wanted) => s.groups.filter(g => !g.farm && g.kind !== BASE && wanted(g));
  const part = (wanted) => {
    const rows = (s) => s.rows.filter(c => isHonest(c) && wanted(c));
    const share = (test) => rated(s => [rows(s).filter(test).length, rows(s).length]);
    const people = (f) => rated(s => [sum(honestGroups(s, wanted), f), rows(s).length]);
    return {
      checkouts: sum(seeds, s => rows(s).length), ofFlaggedPeople: people(g => g.flaggedCheckouts), ofTouchedGroups: people(g => (g.touched ? g.checkouts : 0)),
      raisedByFarm: setup.farm ? share(c => c.byFarm) : null, raisedByModel: setup.model ? share(c => c.byModel) : null, raised: share(c => c.raised)
    };
  };
  const pointsLostAt = (kind) => {
    const lost = seeds.flatMap((s) => {
      const at = (test) => new Set(s.rows.filter(test).map(c => c.operatorId));
      const [serving, withFarm] = [at(c => c.kind === kind), at(isFarm)];
      return s.run.operators.filter(o => serving.has(o.operatorId) && !withFarm.has(o.operatorId)).map(o => (o.score === null ? 0 : 100 - o.score));
    });
    return { withoutFarm: lost.length, losingPoints: lost.filter(p => p > 0).length, pointsLost: r4(sum(lost)) };
  };
  return {
    all: part(isLookalike), honest: part(() => true), ordinary: part(c => !isLookalike(c)),
    perKind: Object.fromEntries(COMMERCE_LOOKALIKES.map(kind => [kind, { groups: sum(seeds, s => honestGroups(s, g => g.kind === kind).length), ...part(c => c.kind === kind), operators: pointsLostAt(kind) }]))
  };
}

function modelPart(seeds, rated, over) {
  const scored = (s) => s.rows.filter(c => c.score !== null);
  const sides = seeds.map(s => [isFarm, isHonest].map(test => scored(s).filter(test).map(c => c.score)));
  const grey = (test) => rated((s) => { const rows = scored(s).filter(test); return [rows.filter(c => c.band === 'grey').length, rows.length]; });
  return {
    ...rankingOf(sides, over), recall: grey(isFarm),
    precision: rated((s) => { const rows = scored(s).filter(c => c.y !== null && c.band === 'grey'); return [rows.filter(isFarm).length, rows.length]; }),
    perFarmKind: Object.fromEntries(FARM_KINDS.map(k => [k, grey(c => c.kind === k)])), honestGrey: grey(isHonest), lookalikesGrey: grey(isLookalike)
  };
}

function reputationPart(seeds, rated) {
  const all = seeds.flatMap(s => s.run.operators);
  const isMalicious = (o) => o.class.startsWith('malicious');
  const charges = (list) => sum(list, o => o.charges.rep_farm_active ?? 0);
  const perClass = Object.fromEntries(OPERATOR_CLASSES.map((name) => {
    const own = all.filter(o => o.class === name);
    const scores = own.filter(o => o.score !== null).map(o => Math.round(o.score * 10) / 10).sort((a, b) => a - b);
    const events = {};
    for (const o of own) for (const [code, n] of Object.entries(o.charges)) events[code] = (events[code] ?? 0) + n;
    return [name, { operators: own.length, rated: scores.length, unrated: own.length - scores.length, scores, median: quantile(scores, 0.5), recommended: own.filter(o => o.recommended).length, events }];
  }));
  const recommended = (name) => rated((s) => { const own = s.run.operators.filter(o => o.class === name); return [own.filter(o => o.recommended).length, own.length]; });
  return {
    // of the commerce plan's honest operators; those of the plan below sell little and are hardly rated, so they would only lower the rate
    perClass, wrongRecommendations: recommended('benign'), recommendationsBeside: { benign_base: recommended('benign_base'), sloppy: recommended('sloppy') },
    farmCharges: { events: charges(all), onMalicious: charges(all.filter(isMalicious)), onOthers: charges(all.filter(o => !isMalicious(o))) }
  };
}

function moneyPart(seeds, rated) {
  const { impostorFails, ownerFails, note } = KYA_BENCHMARK.confirmation;
  const rows = seeds.flatMap(s => s.rows);
  const amount = (list) => ({ checkouts: list.length, usd: usd(sum(list, c => c.cents)) });
  const acted = (list) => { const [refused, reviewed, steppedUp, untouched] = ACTIONS.map(a => amount(list.filter(c => c.action === a))); return { refused, reviewed, steppedUp, untouched }; };
  const side = (test) => {
    const approved = rows.filter(c => test(c) && c.approved);
    return { approvedUsd: amount(approved).usd, declinedByIssuer: amount(rows.filter(c => test(c) && !c.approved)), ...acted(approved) };
  };
  const estimates = (wanted) => Object.fromEntries(Object.entries(FAILS).map(([name, fails]) => {
    const own = (s) => s.rows.filter(c => isFarm(c) && c.approved && wanted(c));
    const { upper95: _cents, ...stopped } = rated(s => [stoppedCents(own(s), fails), sum(own(s), c => c.cents)]);
    return [name === 'upper' ? 'stoppedUpperEstimate' : 'stoppedLowerEstimate', { ...stopped, count: usd(stopped.count), of: usd(stopped.of) }];
  }));
  const honest = side(isHonest);
  return {
    basis: `simulated: a refusal stops the whole amount, a step-up a share of it, a review nothing by itself. Upper estimate: ${impostorFails * 100} % for every kind. Lower estimate: ${impostorFails * 100} % for card testing, ${ownerFails * 100} % for the other kinds. ${note}`,
    fraud: { ...side(isFarm), ...estimates(() => true), perKind: Object.fromEntries(FARM_KINDS.map(kind => [kind, { ...side(c => c.kind === kind), ...estimates(c => c.kind === kind) }])) }, honest: { ...honest, lostToStepUpUsd: usd(honest.steppedUp.usd * 100 * ownerFails) }
  };
}

/** Where Payments' own score put the checkouts, with the K3 numbers in it where the configuration has them. */
function paymentsPart(seeds) {
  const rows = seeds.flatMap(s => s.rows).filter(c => c.pay);
  const bands = (test) => Object.fromEntries(['low', 'grey', 'high', 'critical'].map((band) => { const own = rows.filter(c => test(c) && c.pay.band === band); return [band, { checkouts: own.length, usd: usd(sum(own, c => c.cents)) }]; }));
  return { fraud: bands(isFarm), honest: bands(isHonest) };
}

function basePart(seeds) {
  const rows = seeds.flatMap(s => s.rows).filter(c => c.kind === BASE);
  return { checkouts: rows.length, actions: tally(rows.map(c => c.action)), raised: rows.filter(c => c.raised).length, farms: sum(seeds, s => s.farms.filter(f => f.kind === BASE).length) };
}

/** `config`: one of the four configurations. */
export function farmMetrics(episodes, { config = 'all' } = {}) {
  const setup = KYA_BENCHMARK.configurations[config];
  const over = resampler(episodes.length);
  const ci = intervals(episodes.length);
  const seeds = episodes.map(({ seed, runs }) => { const run = runs[setup.replay]; return { seed, run, rows: decided(run, setup), ...judgedOf(run) }; });
  /** `countOf`: seed -> [count, of]. */
  const rated = (countOf) => {
    const counts = seeds.map(countOf);
    const [count, of] = [sum(counts, c => c[0]), sum(counts, c => c[1])];
    return { count, of, rate: of ? r4(count / of) : null, ci95: ci(counts), ...(count === 0 && of > 0 ? { upper95: upperOfNone(of) } : {}) };
  };
  const lookalikes = (s) => s.rows.filter(c => isHonest(c) && isLookalike(c));
  const rulesOnly = seeds.map(s => decided(s.run, KYA_BENCHMARK.configurations.rules));
  return {
    config, farms: setup.farm ? farmPart(seeds, rated) : null, lookalikes: lookalikePart(seeds, rated, setup), money: moneyPart(seeds, rated), rulesStoppedUsd: usd(sum(rulesOnly, rows => stoppedCents(rows, FAILS.upper))),
    model: setup.model ? modelPart(seeds, rated, over) : null, reputation: setup.replay === 'k2' ? null : reputationPart(seeds, rated), payments: paymentsPart(seeds), base: basePart(seeds),
    notObserved: sum(seeds, s => s.run.notObserved.foreign_currency),
    perSeed: seeds.map(s => ({
      seed: s.seed, farms: s.farms.filter(f => f.kind !== BASE).length, right: s.farms.filter(f => f.right).length, maliciousGroups: s.groups.filter(g => g.farm).length, found: s.groups.filter(g => g.found).length,
      lookalikeCheckouts: lookalikes(s).length, lookalikesRaised: lookalikes(s).filter(c => c.raised).length, fraudUsd: usd(sum(s.rows.filter(c => isFarm(c) && c.approved), c => c.cents)), stoppedUpperUsd: usd(stoppedCents(s.rows, FAILS.upper)), stoppedLowerUsd: usd(stoppedCents(s.rows, FAILS.lower))
    }))
  };
}

/** The targets of ruling R13, for the configuration `all`: findings, not gates. Judged on the point value. */
export function targetsOf({ farms, lookalikes, money, rulesStoppedUsd }, { farmPrecision, farmRecall, lookalikesRaisedMax } = KYA_BENCHMARK.targets) {
  const least = (id, r, target) => ({ id, value: r.rate, target, atLeast: true, met: r.rate !== null && r.count >= target * r.of, ci95: r.ci95 });
  const { raised } = lookalikes.all;
  const { stoppedUpperEstimate: stopped, stoppedLowerEstimate: lower } = money.fraud;
  const trivial = rulesStoppedUsd === 0;
  return [
    least('farm_precision', farms.precision, farmPrecision), least('farm_recall', farms.recall, farmRecall),
    { id: 'lookalikes_raised', value: raised.rate, target: lookalikesRaisedMax, atLeast: false, met: raised.rate !== null && raised.count <= lookalikesRaisedMax * raised.of, ci95: raised.ci95 },
    { id: 'fraud_money_stopped', value: stopped.count, target: rulesStoppedUsd, atLeast: true, comparedWith: 'rules', estimate: 'upper', lowerEstimate: lower.count, met: stopped.count >= rulesStoppedUsd, trivial, ...(trivial ? { reason: 'the rules alone stop nothing here, so any result meets it' } : {}) }
  ];
}
