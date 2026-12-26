// backend/evaluation/seller-risk/detection/cli.js — npm run seller:priority-measure (free, offline)
//   -- --development      seeds 5401-5406, as often as needed: freezes points and limits, writes the report
//   -- --held-out         seeds 5201-5206, ONCE, from a clean commit with frozen points
//   -- --seeds 1,2,3[,4]  a trial with seeds under 100: prints, writes nothing
// Exit code: 0 done (also when a target is missed), 1 refused or failed; then no number is printed.
import { pathToFileURL } from 'url';
import { parseFlags } from '../../safety/classifier/cli-args.js';
import { runDevelopment, runHeldOut, runTrial } from './measure.js';

const USAGE = 'Usage: npm run seller:priority-measure -- --development | --held-out | --seeds a,b,c   (held-out once; seeds under 100 write nothing)';
const whole = (text) => { if (!/^\d{1,2}$/.test(text)) throw Object.assign(new Error('seed_refused'), { code: 'seed_refused' }); return Number(text); };
const pc = (x) => (x * 100).toFixed(1);
const percent = (r) => (r.of === 0 ? '-' : `${pc(r.rate)}% (${r.count}/${r.of}, ${r.ci95.map(pc).join('-')})`);
const row = (label, ...cells) => `${label.padEnd(30)}${cells.map(c => String(c).padEnd(32)).join('')}`.trimEnd();
const NAMES = { measured: 'measured points', handSet: 'hand-set points', presentScore: 'present score (no provider)', arrival: 'order of arrival', withoutRegister: 'without register findings', withoutBlockedLinks: 'without blocked links', withoutBoth: 'without both' };

function targetLines({ fraudstersInFirstQuarter: a, honestHigh: b, honestHighByCountry: c }) {
  return [`target ${a.verdict.toUpperCase()}: fraudsters found in the first quarter ${percent(a.measured)}, at least ${pc(a.atLeast)}%`,
    `target ${b.verdict.toUpperCase()}: honest sellers with high priority ${percent(b.measured)}, at most ${pc(b.atMost)}%`,
    `target ${c.verdict.toUpperCase()}: by country, ${c.highest ? `highest ${c.highest.country} ${pc(c.highest.aboveAverage)} points above the average` : 'none measured'}, at most ${pc(c.atMostAboveAverage)}${c.notMeasured.length ? `; too few honest sellers: ${c.notMeasured.join(', ')}` : ''}`];
}
/** `byAverage`: most sellers are tied, so the average over the ties comes first. */
function settingLines(name, orders, { byAverage = false } = {}) {
  const { firstQuarter: q, priorities, honestHigh, fraudHighByKind, countries, tooLittleKnown } = orders.measured;
  const average = (t) => `${pc(t.rateOnAverage)}%`;
  return ['', name, row('  order', ...(byAverage ? ['found, average over the ties', 'found, by order of arrival'] : ['found in the first quarter']), 'tie at the border: sellers', 'found if fraudsters last-first'),
    ...Object.entries(orders).map(([k, { firstQuarter: { found, tieAtTheBorder: t } }]) => row(`  ${NAMES[k]}`, ...(byAverage ? [average(t)] : []), percent(found), `${t.sellers} (${t.taken} taken)`, `${t.foundIfFraudstersLast}-${t.foundIfFraudstersFirst}, average ${t.foundOnAverage}`)),
    row('  priority', 'high', 'normal', 'low'), ...['fraud', 'honest'].map(c => row(`    ${c}`, ...Object.values(priorities[c]).map(percent))),
    row('  hand-set: honest high', percent(orders.handSet.honestHigh.all)),
    row('  too little known', percent(tooLittleKnown.fraud), percent(tooLittleKnown.honest)),
    row('  kind of fraud', byAverage ? 'first quarter, by arrival' : 'in the first quarter', 'high'), ...Object.keys(q.byKind).map(k => row(`    ${k}`, percent(q.byKind[k]), percent(fraudHighByKind[k]))),
    row('  honest lookalike', 'high'), ...Object.entries(honestHigh.byKind).map(([k, r]) => row(`    ${k}`, percent(r))),
    ...Object.entries(honestHigh.foreignDocument).map(([k, r]) => row(`  honest, ${k === 'with' ? 'foreign' : 'own'} document`, percent(r))),
    row('  country', 'honest and high', 'points above the average'), ...Object.entries(countries).map(([c, x]) => row(`    ${c}`, percent(x.high), x.isMeasured ? pc(x.aboveAverage) : 'too few'))];
}
export function summary({ kind, seeds, targets, leftOut, points, results, limits }) {
  return [`Priority of review (${kind}, seeds ${seeds.join(', ')}); in brackets the counts and the 95 % interval (six seeds: about 86 to 88 %)`, ...targetLines(targets),
    ...(leftOut ? ['', 'each seed scored with points of the others', ...targetLines(leftOut.targets), ...leftOut.seeds.map(s => `  ${s.seed}: found ${pc(s.found)}%, honest high ${pc(s.honestHigh)}%, limits ${s.limits.high}/${s.limits.low}`)] : []),
    '', `limits: high from ${points.limits.high}, low to ${points.limits.low}; hand-set ${points.handSetLimits.high}/${points.handSetLimits.low}`,
    ...(points.honestHighLeftOut ? [`honest high at this limit, with points of the other seeds: ${percent(points.honestHighLeftOut)}`] : []),
    ...(points.estimates ? Object.entries(points.estimates).map(([c, e]) => row(`  ${c}`, `${e.points} ${e.source}${e.heldAt ? `, held at ${e.heldAt}` : ''}${e.isOneClassOnly ? ', one class' : ''}`, `fraud ${e.fraud.count}/${e.fraud.of}`, `honest ${e.honest.count}/${e.honest.of}`, leftOut ? leftOut.pointsBetween[c].join(' to ') : '')) : []),
    ...settingLines('with the simulated provider', results.simulatedProvider), ...settingLines('without a provider (today)', results.noProvider, { byAverage: true }), '', ...limits].join('\n');
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, development = runDevelopment, heldOut = runHeldOut, trial = runTrial } = {}) {
  let p;
  try { p = parseFlags(argv, { development: 'boolean', 'held-out': 'boolean', seeds: 'value' }); } catch (e) { err(e.message); return 1; }
  if (p.help) { out(USAGE); return 0; }
  const { development: isDevelopment, 'held-out': isHeldOut, seeds } = p.values;
  if ([isDevelopment === true, isHeldOut === true, seeds !== undefined].filter(Boolean).length !== 1) { err(USAGE); return 1; }
  try {
    out(summary(await (isDevelopment ? development() : isHeldOut ? heldOut() : trial({ seeds: seeds.split(',').map(whole) }))));
    return 0;
  } catch (e) { err(`failed: ${e.code ?? e.message}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
