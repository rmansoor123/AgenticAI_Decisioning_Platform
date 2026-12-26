// backend/evaluation/seller-risk/links/cli.js — npm run seller:links-measure (free, offline)
//   -- --development        seeds 5301-5306, ONCE per version: writes the report, then prints a summary
//   -- --seeds 1[,2]        a trial with seeds under 100: prints, writes nothing
// Exit code: 0 done (also when a target is missed), 1 refused or failed; then no number is printed.
import { pathToFileURL } from 'url';
import { parseFlags } from '../../safety/classifier/cli-args.js';
import { runDevelopment, runTrial } from './measure.js';

const USAGE = 'Usage: npm run seller:links-measure -- --development   (seeds 5301-5306, once, writes the report)\n       npm run seller:links-measure -- --seeds a[,b]   (trial, seeds under 100, writes nothing)';
const fault = (code) => Object.assign(new Error(code), { code });
/** Digits only: Number('') is 0. */
const whole = (text) => { if (!/^\d{1,4}$/.test(text)) throw fault('seeds_invalid'); return Number(text); };

const percent = (r) => (r.rate === null ? '-' : `${(r.rate * 100).toFixed(1)}% (${r.count}/${r.of}, ${r.ci95.map(x => (x * 100).toFixed(1)).join('-')})`);
const row = (label, ...cells) => `${label.padEnd(34)}${cells.map(c => c.padEnd(30)).join('')}`.trimEnd();
const TARGET_NAMES = { returningWithStrongDetailFound: 'returning sellers with one strong detail found', honestLinkedToBlocked: 'honest sellers linked to a blocked one' };

const WRONG = { linkedToBlocked: 'linked to blocked', nearBlocked: 'near blocked (note)', linkedOrNoted: 'linked or note', inGroupWithFraudster: 'in a group with a fraudster', linkedToBlockedByS1: 'by the rule of S1' };
const share = (x) => `${(x * 100).toFixed(1)} %`;

function missedWords(missed) {
  if (missed === null) return 'no other share can be told';
  if (missed.when === 'never') return 'not missed at any share';
  if (missed.when === 'at_every_share') return 'missed at every share, even without a blocked member';
  const interval = missed.ci95 === null ? '' : ` (${missed.ci95.map(x => (x * 100).toFixed(1)).join('-')})`;
  return `missed ${missed.when === 'above_share' ? 'above' : 'below'} a share of ${share(missed.share)}${interval}`;
}

function targetLine(name, t) {
  const under = name === 'honestLinkedToBlocked' ? ' under the assumed share of groups with a blocked member' : '';
  if (t.verdict === 'not_measured') return `target NOT MEASURED: ${TARGET_NAMES[name]}`;
  const limit = t.atLeast !== undefined ? `at least ${t.atLeast * 100} %` : `at most ${t.atMost * 100} %`;
  const passed = under === '' ? '' : `; ${missedWords(t.missedWhen)}`;
  return `target ${t.verdict.toUpperCase()}${under}: ${TARGET_NAMES[name]} ${percent(t.measured)}, ${limit}${passed}${t.intervalAgrees ? '' : '; the interval includes the target'}`;
}

export function summary({ kind, seeds, targets, returning, ringMembers, junk, honest, groupsTooLarge, widerCircleNotWhole, assumptions, limits }) {
  const wrong = (label, t) => row(label, ...Object.keys(WRONG).map(k => percent(t[k])));
  const back = (label, t) => row(label, ...['found', 'noteOnly', 'foundByS1', 'unreadableDetail'].map(k => percent(t[k])));
  const other = Object.entries(honest.underOtherShares).filter(([, t]) => t !== null);
  const changed = assumptions.returningWhoChangeEverything;
  return [
    `Links between simulated sellers (${kind}, seeds ${seeds.join(', ')}); in brackets the counts and the 95 % interval`,
    ...Object.entries(targets).map(([k, t]) => targetLine(k, t)),
    '', row('returning sellers, at sign-up', 'found', 'note only', 'found by the rule of S1', 'a detail cannot be read'), back('all', returning.all), back('keep one strong detail', returning.keepOneStrongDetail), ...Object.entries(returning.byClass).map(([c, t]) => back(`  ${c}`, t)),
    '', row('ring members', 'found', 'found by the rule of S1'), row('at their own sign-up', percent(ringMembers.atSignup.found), percent(ringMembers.atSignup.foundByS1)),
    row('  without the first of each ring', percent(ringMembers.atSignup.foundWithoutTheFirst), percent(ringMembers.atSignup.foundByS1WithoutTheFirst)), row('when the whole ring is there', percent(ringMembers.atEnd.found), percent(ringMembers.atEnd.foundByS1)),
    '', row('junk sign-ups', 'linked to blocked', 'note only'), row('all', percent(junk.linkedToBlocked), percent(junk.noteOnly)),
    ...Object.entries({ atSignup: 'at sign-up', atEnd: 'at the end' }).flatMap(([at, words]) => ['', row(`honest sellers, ${words}`, ...Object.values(WRONG)), wrong('all', honest[at].all),
      ...Object.entries(honest[at].byKind).map(([k, t]) => wrong(`  ${k}`, t)), wrong('who know no blocked seller', honest[at].allOthers), ...Object.entries(honest[at].honestWhoKnowABlockedSeller).map(([k, t]) => wrong(`  knows one: ${k}`, t))]),
    '', 'all honest sellers at sign-up, if another share of the groups had a blocked member',
    ...(other.length === 0 ? [] : [row('  share', ...other[0][1].rates.map(r => share(r.share))), ...other.map(([k, t]) => row(`  ${WRONG[k]}`, ...t.rates.map(r => `${share(r.rate)} (${r.ci95.map(x => (x * 100).toFixed(1)).join('-')})`)))]),
    '', `groups too large: ${percent(groupsTooLarge)}`, `wider circle not read whole: ${percent(widerCircleNotWhole)}`,
    '', 'ASSUMPTIONS of the plan, no findings', `returning sellers who change everything: ${changed.count} of ${changed.of}`, 'groups of honest sellers with a blocked member in this run',
    ...Object.entries(honest.groups).map(([k, g]) => row(`  ${k}`, `${g.withBlocked} of ${g.groups}`)),
    '', ...limits,
  ].join('\n');
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, development = runDevelopment, trial = runTrial } = {}) {
  let p;
  try { p = parseFlags(argv, { development: 'boolean', seeds: 'value' }); } catch (e) { err(e.message); return 1; }
  if (p.help) { out(USAGE); return 0; }
  const { seeds, development: isDevelopment } = p.values;
  if ((isDevelopment === true) === (seeds !== undefined)) { err(USAGE); return 1; }
  try {
    out(summary(isDevelopment ? await development() : await trial({ seeds: seeds.split(',').map(whole) })));
    return 0;
  } catch (e) { err(`failed: ${e.code ?? e.message}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
