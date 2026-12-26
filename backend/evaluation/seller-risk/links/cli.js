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

export function summary({ kind, seeds, targets, returning, ringMembers, junk, honest, groupsTooLarge, limits }) {
  const wrong = (label, t) => row(label, ...['linkedToBlocked', 'nearBlocked', 'inGroupWithFraudster', 'linkedToBlockedByS1'].map(k => percent(t[k])));
  const back = (label, t) => row(label, ...['found', 'noteOnly', 'foundByS1'].map(k => percent(t[k])));
  return [
    `Links between simulated sellers (${kind}, seeds ${seeds.join(', ')}); in brackets the counts and the 95 % interval`,
    ...Object.entries(targets).map(([k, t]) => `target ${t.verdict.toUpperCase()}: ${TARGET_NAMES[k]} ${percent(t.measured)}${t.verdict === 'not_measured' ? '' : `, ${t.atLeast !== undefined ? `at least ${t.atLeast * 100}` : `at most ${t.atMost * 100}`} %${t.intervalAgrees ? '' : '; the interval includes the target'}`}`),
    `changed everything and cannot be found: ${percent(returning.changedEverything)} of the returning sellers`,
    '', row('returning sellers, at sign-up', 'found', 'note only', 'found by the rule of S1'), back('all', returning.all), back('keep one strong detail', returning.keepOneStrongDetail), ...Object.entries(returning.byClass).map(([c, t]) => back(`  ${c}`, t)),
    '', row('ring members', 'found', 'found by the rule of S1'), row('at sign-up, without the first', percent(ringMembers.atSignup.foundOfLaterMembers), percent(ringMembers.atSignup.foundByS1)), row('at the end', percent(ringMembers.atEnd.found), percent(ringMembers.atEnd.foundByS1)),
    row('junk sign-ups', 'linked to blocked', 'note only'), row('all', percent(junk.linkedToBlocked), percent(junk.noteOnly)),
    ...Object.entries({ atSignup: 'at sign-up', atEnd: 'at the end' }).flatMap(([at, words]) => ['', row(`honest sellers, ${words}`, 'linked to blocked', 'near blocked', 'in a group with a fraudster', 'linked by the rule of S1'), wrong('all', honest[at].all),
      ...Object.entries(honest[at].byKind).map(([k, t]) => wrong(`  ${k}`, t)), wrong('who know no blocked seller', honest[at].allOthers), ...Object.entries(honest[at].honestWhoKnowABlockedSeller).map(([k, t]) => wrong(`  knows one: ${k}`, t))]),
    '', `groups too large to judge: ${percent(groupsTooLarge)}`, '', ...limits,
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
