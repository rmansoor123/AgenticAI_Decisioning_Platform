// backend/evaluation/seller-risk/cli.js — npm run seller:baseline (free, offline)
//   -- --write-report                  seeds 5101-5106, 200 sellers each, ONCE per version: writes the report, then prints a summary
//   -- --seeds 1[,2] [--count 100] [--repetitions 2]   a trial with seeds under 100: prints, writes nothing
// Exit code: 0 done, 1 refused or failed; then no number is printed.
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { runBaseline, runTrial } from './baseline.js';

const USAGE = 'Usage: npm run seller:baseline -- --write-report   (seeds 5101-5106, once, writes the report)\n       npm run seller:baseline -- --seeds a[,b] [--count 100] [--repetitions 2]   (trial, seeds under 100, writes nothing)';
const fault = (code) => Object.assign(new Error(code), { code });
/** Digits only: Number('') is 0. */
const whole = (text, code) => { if (!/^\d{1,4}$/.test(text)) throw fault(code); return Number(text); };

const percent = (r) => (r.rate === null ? '-' : `${(r.rate * 100).toFixed(1)}% (${r.count}/${r.of})`);
const HEADINGS = { nothing: 'nothing', kycVerified: 'kycVerified', bankVerified: 'bankVerified', both: 'both', bothAndIdScan: 'both, ID scan' };
const GROUPS = { all: 'all', us: 'US', other: 'other' };
/** First the approvals by what the seller states, side by side; then what they rest on; then one line per setting. */
export function summary({ about, approvals, kind, seeds, present, honest, network }) {
  const row = (label, cells) => `${label.padEnd(32)}${cells.map(c => c.padEnd(18)).join('')}`.trimEnd();
  const line = (name, t) => `${name.padEnd(36)} ${['fraud', 'honest'].map(c => `${c}: approved ${percent(t.byClass[c].approved)}, to a person ${percent(t.byClass[c].toPerson)}, rejected ${percent(t.byClass[c].rejected)}`).join(' | ')}`;
  return [
    `Approved by the present decision, by what the seller states (${kind}, seeds ${seeds.join(', ')})`,
    row('', Object.values(HEADINGS)),
    ...Object.entries(approvals).flatMap(([setting, groups]) => Object.entries(groups).flatMap(([group, by]) =>
      Object.entries(by).map(([c, r]) => row(`${setting}, ${GROUPS[group]}, ${c}`, Object.keys(HEADINGS).map(states => percent(r[states])))))),
    '', ...about, '',
    ...Object.entries(present).flatMap(([plan, by]) => Object.entries(by).map(([states, t]) => line(`present, ${plan}, ${states}`, t))),
    ...Object.entries(honest).map(([setting, t]) => line(`honest, ${setting}`, t)),
    '', `Requests tried and refused: ${network.requests}, sockets: ${network.sockets}`,
  ].join('\n');
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, baseline = runBaseline, trial = runTrial } = {}) {
  let p;
  try { p = parseFlags(argv, { 'write-report': 'boolean', seeds: 'value', count: 'value', repetitions: 'value' }); } catch (e) { err(e.message); return 1; }
  if (p.help) { out(USAGE); return 0; }
  const { seeds, count, repetitions, 'write-report': write } = p.values;
  if ((write === true) === (seeds !== undefined) || (write && (count !== undefined || repetitions !== undefined))) { err(USAGE); return 1; }
  try {
    const report = write ? await baseline() : await trial({
      seeds: seeds.split(',').map(s => whole(s, 'seeds_invalid')),
      ...(count !== undefined && { count: whole(count, 'count_invalid') }), ...(repetitions !== undefined && { repetitions: whole(repetitions, 'repetitions_invalid') }),
    });
    out(summary(report));
    return 0;
  } catch (e) { err(`failed: ${e.code ?? e.message}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
