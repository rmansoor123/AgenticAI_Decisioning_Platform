// backend/evaluation/kya/farm-dev.js — development measurements of the farm rule (plan K3 Task 2b, ruling S16; free, offline):
//   node backend/evaluation/kya/farm-dev.js [--seeds 2200-2239] [--every 60] [--sensitivity] [--cache <dir>]
//   node backend/evaluation/kya/farm-dev.js --confirm      (seeds 2300-2339: once, after the last change of the rule)
// Replays commerce plans through the real ingress, verification, Payments and observer, takes the stored kya_behaviour rows as the farm job
// reads them (the issuer's answers joined from pay_checkouts), and runs detectFarms at the job's times over the 48 hours. No other seed is
// accepted: the numbers are for choosing the rule and are optimistic by construction. The accuracy report is Task 7's.
//
// What is counted. The farms that successive ticks find at one operator are one farm when they share a member (as FarmService keeps
// them), with every member it ever named: a wrong member that a later tick drops still was wrong. A farm is right when at least 80 % of
// its members belong to one malicious group; that group is found then. Everything else is a false farm, charged to the kinds of its
// members. Rows of the K2 plan under the commerce plan carry no groupId on their labels and are reported apart.
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { detectFarms, farmConfigOf } from '../../agents/core/agent-identity/farm-detect.js';
import { COMMERCE_SPAN_MS, FARM_KINDS } from '../../services/kya/simulator/commerce-world.js';
import { simRunIdFor } from '../../services/kya/simulator/ids.js';
import { planK2Run } from '../../services/kya/simulator/plan-k2.js';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { replayKyaPlan } from './replay.js';
import { KYA_EVAL_ANCHOR } from './seeds.js';

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
export const DEVELOPMENT_SEEDS = Object.freeze(range(2200, 2239));
export const CONFIRMATION_SEEDS = Object.freeze(range(2300, 2339));
export const PURE_SHARE = 0.8;
const ANCHOR_MS = Date.parse(KYA_EVAL_ANCHOR);
const MIN = 60000;
/** Rows of the plan under the commerce plan. */
const BASE = 'base';
const CONFIGS = Object.freeze({ farm: 'kya-farm-v2', behaviour: 'kya-behaviour-v2' });
const fault = (code) => Object.assign(new Error(code), { code });

export const loadRuleConfigs = () => Object.fromEntries(Object.entries(CONFIGS).map(([k, name]) => [k, JSON.parse(readFileSync(new URL(`../../services/kya/config/${name}.json`, import.meta.url), 'utf8'))]));

export function assertDevelopmentSeeds(seeds, { confirm = false } = {}) {
  const allowed = confirm ? CONFIRMATION_SEEDS : DEVELOPMENT_SEEDS;
  if (!seeds.length || new Set(seeds).size !== seeds.length || !seeds.every(s => allowed.includes(s))) throw fault('seed_not_for_development');
  return seeds;
}

/** One seed -> [{ row, kind, groupId }]: the behaviour rows with `declined`, and what the plan says of each. */
export async function labelledRowsOf(seed) {
  const plan = planK2Run({ runId: simRunIdFor(seed, ANCHOR_MS), seed, minutes: 10, commerce: {} });
  const r = await replayKyaPlan(plan, { anchorMs: ANCHOR_MS, k2: true, payments: true });
  if (r.payProblems.length || r.behaviour.some(b => b.status !== 'ok')) throw fault('replay_incomplete');
  return labelOf(plan, r);
}
/** `declined` is null for a checkout that the issuer has not answered. */
export function labelOf(plan, r) {
  const stepOf = new Map(r.outcomes.map(o => [o.requestId, o.stepId]));
  const labels = new Map(plan.labels.map(l => [l.stepId, l]));
  const answerOf = new Map(r.payCheckouts.map(c => [c.checkoutId, c.issuer?.decision]));
  return r.behaviour.map((b) => {
    const label = labels.get(stepOf.get(b.requestId));
    const decision = answerOf.get(b.checkoutId);
    const { features: _f, families: _m, decision: _d, ...stored } = b;   // of the rule that ran in the replay, not of the one measured
    return { row: { ...stored, declined: typeof decision === 'string' ? decision === 'declined' : null }, kind: label.groupId === undefined ? BASE : label.kind, groupId: label.groupId ?? null };
  });
}

/** The farms the job would have kept over the run: [{ operatorId, members: Set, families: Set, firstFoundMs }]. */
export function farmsOverTime(rows, config, { everyMinutes = 60 } = {}) {
  const kept = [];
  for (let at = everyMinutes * MIN; at <= COMMERCE_SPAN_MS; at += everyMinutes * MIN) {
    const nowMs = ANCHOR_MS + at;
    for (const f of detectFarms({ rows, config, nowIso: new Date(nowMs).toISOString() }).farms) {
      const same = kept.filter(k => k.operatorId === f.operatorId && f.members.some(m => k.members.has(m)));
      const farm = same[0] ?? { operatorId: f.operatorId, members: new Set(), families: new Set(), firstFoundMs: nowMs };
      for (const other of same.slice(1)) { other.members.forEach(m => farm.members.add(m)); other.families.forEach(x => farm.families.add(x)); kept.splice(kept.indexOf(other), 1); }
      f.members.forEach(m => farm.members.add(m)); f.families.forEach(x => farm.families.add(x));
      if (!same.length) kept.push(farm);
    }
  }
  return kept;
}

/** `labelled`: of one seed; `farms`: of farmsOverTime. -> { groups, farms }, the raw material of the tables. */
export function judge(labelled, farms) {
  const people = new Map();   // principal -> { kind, groupId }; a person belongs to one group
  const groups = new Map();
  for (const { row, kind, groupId } of labelled) {
    if (!row.principalKey) continue;
    people.set(row.principalKey, { kind, groupId });
    const id = groupId ?? `${kind}|${row.principalKey}`;
    if (!groups.has(id)) groups.set(id, { id, kind, farm: FARM_KINDS.includes(kind), members: new Set(), checkouts: 0, flaggedCheckouts: 0, firstMs: Infinity, found: false, touched: false, foundAfterMs: null, named: 0 });
    const g = groups.get(id);
    g.members.add(row.principalKey); g.checkouts++; g.firstMs = Math.min(g.firstMs, Date.parse(row.ts));
  }
  const flagged = new Set(farms.flatMap(f => [...f.members]));
  for (const { row, kind, groupId } of labelled) if (flagged.has(row.principalKey)) groups.get(groupId ?? `${kind}|${row.principalKey}`).flaggedCheckouts++;
  for (const g of groups.values()) { g.named = [...g.members].filter(m => flagged.has(m)).length; g.touched = g.named > 0; }
  const judged = farms.map((f) => {
    const byGroup = new Map();
    for (const m of f.members) { const p = people.get(m); const id = p.groupId ?? `${p.kind}|${m}`; byGroup.set(id, (byGroup.get(id) ?? 0) + 1); }
    const [id, n] = [...byGroup].filter(([g]) => groups.get(g).farm).sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
    const right = n >= PURE_SHARE * f.members.size;
    if (right) { const g = groups.get(id); g.found = true; g.foundAfterMs = Math.min(g.foundAfterMs ?? Infinity, f.firstFoundMs - g.firstMs); }
    const farmMembers = [...f.members].filter(m => FARM_KINDS.includes(people.get(m).kind)).length;
    const kinds = {};
    for (const m of f.members) kinds[people.get(m).kind] = (kinds[people.get(m).kind] ?? 0) + 1;
    return { right, families: [...f.families].sort(), size: f.members.size, farmMembers, kinds, kind: Object.entries(kinds).sort((a, b) => b[1] - a[1])[0][0] };
  });
  return { groups: [...groups.values()], farms: judged };
}

const ratio = (a, b) => (b ? Number((a / b).toFixed(4)) : null);
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);

/** `results`: judge() of every seed. */
export function summaryOf(results) {
  const groups = results.flatMap(r => r.groups); const farms = results.flatMap(r => r.farms);
  const commerce = farms.filter(f => f.kind !== BASE);
  const kinds = [...new Set(groups.map(g => g.kind))].sort((a, b) => FARM_KINDS.includes(b) - FARM_KINDS.includes(a) || a.localeCompare(b));
  const perKind = Object.fromEntries(kinds.map((kind) => {
    const own = groups.filter(g => g.kind === kind);
    const farm = FARM_KINDS.includes(kind);
    const hours = own.filter(g => g.found).map(g => g.foundAfterMs / 3600e3).sort((a, b) => a - b);
    const found = own.filter(g => g.found);
    return [kind, {
      groups: own.length, ...(farm ? { found: found.length, recall: ratio(found.length, own.length), memberRecall: ratio(sum(own, g => g.named), sum(own, g => g.members.size)), hoursP50: quantile(hours, 0.5), hoursP90: quantile(hours, 0.9) } : {}),
      touched: own.filter(g => g.touched).length, checkouts: sum(own, g => g.checkouts), flaggedCheckouts: sum(own, g => g.flaggedCheckouts)
    }];
  }));
  const bad = groups.filter(g => g.farm); const honest = groups.filter(g => !g.farm && g.kind !== BASE);
  const touched = honest.filter(g => g.touched);   // groups with at least one flagged person
  return {
    seeds: results.length, farms: commerce.length, right: commerce.filter(f => f.right).length, precision: ratio(commerce.filter(f => f.right).length, commerce.length),
    malicious: bad.length, found: bad.filter(g => g.found).length, recall: ratio(bad.filter(g => g.found).length, bad.length),
    memberPrecision: ratio(sum(commerce, f => f.farmMembers), sum(commerce, f => f.size)), memberRecall: ratio(sum(bad, g => g.named), sum(bad, g => g.members.size)),
    honestCheckouts: sum(honest, g => g.checkouts), honestFlagged: sum(honest, g => g.flaggedCheckouts), honestFlaggedShare: ratio(sum(honest, g => g.flaggedCheckouts), sum(honest, g => g.checkouts)),
    honestTouched: sum(touched, g => g.checkouts), honestTouchedShare: ratio(sum(touched, g => g.checkouts), sum(honest, g => g.checkouts)),
    baseFarms: farms.length - commerce.length, perKind
  };
}
export const measure = (bySeed, config, options) => summaryOf([...bySeed.values()].map(labelled => judge(labelled, farmsOverTime(labelled.map(l => l.row), config, options))));

export function tableOf(s) {
  const n1 = (v) => (v === null || v === undefined ? '-' : v.toFixed(1));
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [
    `farms ${s.farms}, right ${s.right}: precision ${s.precision}; malicious groups ${s.malicious}, found ${s.found}: recall ${s.recall}`,
    `members: precision ${s.memberPrecision}, recall ${s.memberRecall}; honest checkouts flagged ${s.honestFlagged}/${s.honestCheckouts} (${s.honestFlaggedShare}), checkouts of touched honest groups ${s.honestTouched}/${s.honestCheckouts} (${s.honestTouchedShare}); farms in base traffic ${s.baseFarms}`,
    line(['kind', 'groups', 'found', 'recall', 'member recall', 'hours p50', 'hours p90', 'groups flagged', 'checkouts flagged']), line(Array(9).fill('---')),
    ...Object.entries(s.perKind).map(([kind, k]) => line([kind, k.groups, k.found ?? '-', k.recall ?? '-', k.memberRecall ?? '-', n1(k.hoursP50), n1(k.hoursP90), k.touched, `${k.flaggedCheckouts}/${k.checkouts}`]))
  ].join('\n');
}

/** Every value of the rule moved by 20 % each way, alone; counts stay whole numbers and move by at least 1. `minPrincipals` only up: less
 *  than 3 is refused. */
export function* neighboursOf({ farm, behaviour }) {
  const moved = (v, by) => (Number.isInteger(v) ? Math.round(v * by) === v ? v + Math.sign(by - 1) : Math.round(v * by) : Number((v * by).toFixed(4)));
  for (const [family, patterns] of Object.entries(behaviour.families)) for (const [i, pattern] of patterns.entries()) for (const id of Object.keys(pattern)) for (const by of [0.8, 1.2]) {
    const b = structuredClone(behaviour);
    b.families[family][i][id] = moved(pattern[id], by);
    yield { name: `${family}[${i}].${id}`, from: pattern[id], to: b.families[family][i][id], farm, behaviour: b };
  }
  for (const by of [0.8, 1.2]) {
    const b = structuredClone(behaviour);
    b.windowMinutes.sale = moved(b.windowMinutes.sale, by);
    yield { name: 'windowMinutes.sale', from: behaviour.windowMinutes.sale, to: b.windowMinutes.sale, farm, behaviour: b };
  }
  for (const by of [0.8, 1.2]) yield { name: 'minInstrumentsTried', from: farm.minInstrumentsTried, to: moved(farm.minInstrumentsTried, by), farm: { ...farm, minInstrumentsTried: moved(farm.minInstrumentsTried, by) }, behaviour };
  yield { name: 'minPrincipals', from: farm.minPrincipals, to: moved(farm.minPrincipals, 1.2), farm: { ...farm, minPrincipals: moved(farm.minPrincipals, 1.2) }, behaviour };
}

async function loadSeeds(seeds, cacheDir) {
  const bySeed = new Map();
  for (const seed of seeds) {
    const file = cacheDir && path.join(cacheDir, `kya-farm-dev-${seed}.json`);
    if (file && existsSync(file)) { bySeed.set(seed, JSON.parse(readFileSync(file, 'utf8'))); continue; }
    const labelled = await labelledRowsOf(seed);
    if (file) { mkdirSync(cacheDir, { recursive: true }); writeFileSync(file, JSON.stringify(labelled)); }
    bySeed.set(seed, labelled);
  }
  return bySeed;
}

export async function main(argv) {
  const flags = parseFlags(argv, { seeds: 'value', every: 'value', sensitivity: 'boolean', cache: 'value', confirm: 'boolean' });
  if (flags.help) { console.log('usage: node backend/evaluation/kya/farm-dev.js [--seeds 2200-2239] [--every <minutes>] [--sensitivity] [--cache <dir>] | --confirm'); return 0; }
  const { values: v } = flags;
  if (v.confirm && (v.seeds || v.sensitivity || v.cache)) throw fault('confirm_takes_no_options');
  const wanted = /^(\d{1,4})(?:-(\d{1,4}))?$/.exec(v.seeds ?? '2200-2239');
  if (!wanted) throw fault('seeds_invalid');
  const seeds = v.confirm ? [...CONFIRMATION_SEEDS] : range(Number(wanted[1]), Number(wanted[2] ?? wanted[1]));
  assertDevelopmentSeeds(seeds, { confirm: v.confirm === true });
  const everyMinutes = Number(v.every ?? 60);
  if (!Number.isSafeInteger(everyMinutes) || everyMinutes < 5) throw fault('every_invalid');
  const rule = loadRuleConfigs();
  const bySeed = await loadSeeds(seeds, v.cache);
  console.log(`rule ${rule.farm.version} / ${rule.behaviour.version}, seeds ${seeds[0]}-${seeds.at(-1)}, a tick every ${everyMinutes} min`);
  console.log(tableOf(measure(bySeed, farmConfigOf(rule.farm, rule.behaviour), { everyMinutes })));
  if (v.sensitivity) {
    console.log('\n| value | from | to | precision | recall | honest checkouts flagged |\n|---|---|---|---|---|---|');
    for (const n of neighboursOf(rule)) {
      const s = measure(bySeed, farmConfigOf(n.farm, n.behaviour), { everyMinutes });
      console.log(`| ${n.name} | ${n.from} | ${n.to} | ${s.precision} | ${s.recall} | ${s.honestFlaggedShare} |`);
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => { console.error(`farm-dev failed: ${err.code ?? err.message}`); process.exitCode = 1; });
