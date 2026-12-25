// backend/evaluation/kya/farm-metrics.js — what the calibration, the held-out evaluation and the benchmark of agent-farm detection
// count (plan K3 Task 7). Pure: `episodes` are those of farm-episode.js, one per seed; the result holds counts, rates and codes, and
// no key or id of a person, an operator or a farm.
//  * Every rate is { count, of, rate, ci95 }. The interval is a bootstrap over the seeds, because checkouts of one seed share a world:
//    with six seeds it is rough. Nothing measured is null, never 0 or 1.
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
/** `n` seeds -> ([[count, of] per seed]) -> [low, high] of count / of over the same resamples of the seeds every time, or null. */
export function intervals(n, { samples, key } = KYA_BENCHMARK.bootstrap) {
  if (n < 2) return () => null;
  const rng = createRng(`${key}:${n}`);
  const drawn = Array.from({ length: samples }, () => Array.from({ length: n }, () => rng.int(0, n - 1)));
  return (counts) => {
    const values = [];
    for (const seeds of drawn) {
      let count = 0; let of = 0;
      for (const i of seeds) { count += counts[i][0]; of += counts[i][1]; }
      if (of > 0) values.push(count / of);
    }
    values.sort((a, b) => a - b);
    return values.length ? [r4(quantile(values, 0.025)), r4(quantile(values, 0.975))] : null;
  };
}
/** Mann-Whitney; ties count one half. */
export function aucOf(positive, negative) {
  if (!positive.length || !negative.length) return null;
  const all = [...positive.map(v => [v, 1]), ...negative.map(v => [v, 0])].sort((a, b) => a[0] - b[0]);
  let ranks = 0;
  for (let i = 0, j; i < all.length; i = j) {
    for (j = i; j < all.length && all[j][0] === all[i][0];) j++;
    for (let k = i; k < j; k++) if (all[k][1]) ranks += (i + 1 + j) / 2;
  }
  return r4((ranks - (positive.length * (positive.length + 1)) / 2) / (positive.length * negative.length));
}
/** Over distinct scores from the highest, tied ones together, as scikit-learn. */
export function averagePrecisionOf(positive, negative) {
  if (!positive.length || !negative.length) return null;
  const all = [...positive.map(v => [v, 1]), ...negative.map(v => [v, 0])].sort((a, b) => b[0] - a[0]);
  let hits = 0; let area = 0;
  for (let i = 0, j; i < all.length; i = j) {
    const before = hits;
    for (j = i; j < all.length && all[j][0] === all[i][0]; j++) hits += all[j][1];
    area += ((hits - before) / positive.length) * (hits / j);
  }
  return r4(area);
}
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
/** Of the money of farms, what the actions stop. */
const stoppedCents = (rows) => sum(rows.filter(c => isFarm(c) && c.approved), c => (c.action === 'refuse' ? c.cents : c.action === 'stepup' ? c.cents * KYA_BENCHMARK.confirmation.impostorFails : 0));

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

function modelPart(seeds, rated) {
  const scored = (s) => s.rows.filter(c => c.score !== null);
  const scores = (test) => seeds.flatMap(s => scored(s).filter(test).map(c => c.score));
  const grey = (test) => rated((s) => { const rows = scored(s).filter(test); return [rows.filter(c => c.band === 'grey').length, rows.length]; });
  return {
    auc: aucOf(scores(isFarm), scores(isHonest)), averagePrecision: averagePrecisionOf(scores(isFarm), scores(isHonest)), recall: grey(isFarm),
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
  return {
    perClass, wrongRecommendations: rated((s) => { const own = s.run.operators.filter(o => !isMalicious(o)); return [own.filter(o => o.recommended).length, own.length]; }),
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
  const stopped = rated(s => [stoppedCents(s.rows), sum(s.rows.filter(c => isFarm(c) && c.approved), c => c.cents)]);
  const honest = side(isHonest);
  return {
    basis: `simulated: a refusal stops the whole amount, a step-up ${impostorFails * 100} % of it, a review nothing by itself. ${note}`,
    fraud: { ...side(isFarm), stopped: { ...stopped, count: usd(stopped.count), of: usd(stopped.of) } }, honest: { ...honest, lostToStepUpUsd: usd(honest.steppedUp.usd * 100 * ownerFails) }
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
  const ci = intervals(episodes.length);
  const seeds = episodes.map(({ seed, runs }) => { const run = runs[setup.replay]; return { seed, run, rows: decided(run, setup), ...judgedOf(run) }; });
  /** `countOf`: seed -> [count, of]. */
  const rated = (countOf) => {
    const counts = seeds.map(countOf);
    const [count, of] = [sum(counts, c => c[0]), sum(counts, c => c[1])];
    return { count, of, rate: of ? r4(count / of) : null, ci95: ci(counts) };
  };
  const lookalikes = (s) => s.rows.filter(c => isHonest(c) && isLookalike(c));
  const rulesOnly = seeds.map(s => decided(s.run, KYA_BENCHMARK.configurations.rules));
  return {
    config, farms: setup.farm ? farmPart(seeds, rated) : null, lookalikes: lookalikePart(seeds, rated, setup), money: moneyPart(seeds, rated), rulesStoppedUsd: usd(sum(rulesOnly, stoppedCents)),
    model: setup.model ? modelPart(seeds, rated) : null, reputation: setup.replay === 'k2' ? null : reputationPart(seeds, rated), payments: paymentsPart(seeds), base: basePart(seeds),
    notObserved: sum(seeds, s => s.run.notObserved.foreign_currency),
    perSeed: seeds.map(s => ({
      seed: s.seed, farms: s.farms.filter(f => f.kind !== BASE).length, right: s.farms.filter(f => f.right).length, maliciousGroups: s.groups.filter(g => g.farm).length, found: s.groups.filter(g => g.found).length,
      lookalikeCheckouts: lookalikes(s).length, lookalikesRaised: lookalikes(s).filter(c => c.raised).length, fraudUsd: usd(sum(s.rows.filter(c => isFarm(c) && c.approved), c => c.cents)), stoppedUsd: usd(stoppedCents(s.rows))
    }))
  };
}

/** The targets of ruling R13, for the configuration `all`: findings, not gates. Judged on the point value. */
export function targetsOf({ farms, lookalikes, money, rulesStoppedUsd }, { farmPrecision, farmRecall, lookalikesRaisedMax } = KYA_BENCHMARK.targets) {
  const least = (id, r, target) => ({ id, value: r.rate, target, atLeast: true, met: r.rate !== null && r.count >= target * r.of, ci95: r.ci95 });
  const { raised } = lookalikes.all;
  const { stopped } = money.fraud;
  return [
    least('farm_precision', farms.precision, farmPrecision), least('farm_recall', farms.recall, farmRecall),
    { id: 'lookalikes_raised', value: raised.rate, target: lookalikesRaisedMax, atLeast: false, met: raised.rate !== null && raised.count <= lookalikesRaisedMax * raised.of, ci95: raised.ci95 },
    { id: 'fraud_money_stopped', value: stopped.count, target: rulesStoppedUsd, atLeast: true, comparedWith: 'rules', met: stopped.count >= rulesStoppedUsd }
  ];
}
