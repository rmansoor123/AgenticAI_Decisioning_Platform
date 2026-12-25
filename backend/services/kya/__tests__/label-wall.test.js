// plan K1 R10 / ruling 19: KYA ground truth is never visible to detection code; no KYA file reaches Payments or ATO ground truth.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const GT = path.join(BACKEND, 'services/kya/simulator/ground-truth-store.js');
const SIM = path.join(BACKEND, 'services/kya/simulator');
const TABLE = 'kya_ground_truth';
const TABLE_NAME_ALLOWED = new Set([path.join(BACKEND, 'services/kya/tables.js')]);
const OTHER_GT = ['services/payments/simulator/ground-truth-store.js', 'services/ato/simulator/ground-truth-store.js'].map(f => path.join(BACKEND, f));
const scanned = () => [...listSourceFiles(path.join(BACKEND, 'agents')), ...listSourceFiles(path.join(BACKEND, 'services/kya'), { exclude: [SIM] })];
/** Every production KYA module outside the simulator, plus the core: the detection side. */
const DETECTION_ENTRIES = () => [...listSourceFiles(path.join(BACKEND, 'services/kya'), { exclude: [SIM] }), ...listSourceFiles(path.join(BACKEND, 'agents/core/agent-identity'))].filter(f => f.endsWith('.js'));
/** A command that a person starts, no detection: it brings the shared fairness command, whose flag parser lives in evaluation/. */
const FAIRNESS_CLI = path.join(BACKEND, 'services/kya/governance/fairness-cli.js');
/** The held-out report of the liability rules by the name of its constant, and the folder it lies in, written as one path or in parts. */
const REPORT_NAME = /\bLIABILITY_REPORT\b/;
const REPORTS_FOLDER = /\bkya['"`]?\s*[/,]\s*['"`]?reports\b/;
const isTarget = (to, target) => to === target || to === target.replace(/\.js$/, '');
function closure(entry) {
  const seen = new Set();
  const visit = (f) => {
    if (seen.has(f) || !existsSync(f)) return;
    seen.add(f);
    for (const spec of findImports(readFileSync(f, 'utf8'))) { const to = resolveImport(f, spec); if (to) visit(/\.(js|json)$/.test(to) ? to : `${to}.js`); }
  };
  visit(entry);
  return seen;
}

describe('KYA label wall', () => {
  it('the ground-truth module is where the wall expects it', () => expect(readFileSync(GT, 'utf8')).toContain(`export const GROUND_TRUTH_TABLE = '${TABLE}'`));
  it('scans the detection side (not vacuous) and leaves the simulator out', () => {
    const e = DETECTION_ENTRIES();
    expect(e).toContain(path.join(BACKEND, 'services/kya/verifier.js'));
    expect(e).toContain(path.join(BACKEND, 'agents/core/agent-identity/verify-request.js'));
    expect(e.some(f => f.startsWith(SIM + path.sep))).toBe(false);
  });
  it('no scanned module imports the ground-truth module or names its table (tables.js excepted)', () => {
    expect(scanned().flatMap(f => findImports(readFileSync(f, 'utf8')).filter(s => isTarget(resolveImport(f, s) || '', GT)).map(s => `${path.relative(BACKEND, f)} -> ${s}`))).toEqual([]);
    expect(scanned().filter(f => !TABLE_NAME_ALLOWED.has(f) && readFileSync(f, 'utf8').includes(TABLE)).map(f => path.relative(BACKEND, f))).toEqual([]);
  });
  it('no detection entry reaches the simulator or the ground truth, even transitively', () => {
    for (const e of DETECTION_ENTRIES()) expect([...closure(e)].filter(f => isTarget(f, GT) || f.startsWith(SIM + path.sep)), path.relative(BACKEND, e)).toEqual([]);
    expect(closure(path.join(BACKEND, 'services/kya/verifier.js')).size).toBeGreaterThan(10);
  });
  it('no production module anywhere imports the KYA simulator or evaluation/kya', () => {
    const EVAL = path.join(BACKEND, 'evaluation/kya');
    // everything under backend/ except generated reports and the evaluation, so a new directory is covered without a change here
    const NOT_PRODUCTION = ['coverage', 'evaluation'].map(d => path.join(BACKEND, d));
    const files = listSourceFiles(BACKEND, { exclude: [SIM, ...NOT_PRODUCTION] }).filter(f => /\.m?js$/.test(f));
    const scannedDirs = new Set(files.map(f => path.relative(BACKEND, f).split(path.sep)[0]));
    for (const d of ['agents', 'gateway', 'graph', 'mcp', 'services', 'shared', 'streaming', 'telemetry']) expect(scannedDirs, d).toContain(d);
    const walled = (to) => [SIM, EVAL].some(d => to === d || to.startsWith(d + path.sep));
    expect(files.flatMap(f => findImports(readFileSync(f, 'utf8')).filter(s => walled(resolveImport(f, s) || '')).map(s => `${path.relative(BACKEND, f)} -> ${s}`))).toEqual([]);
  });
  it('no detection entry reaches any evaluation code, even transitively', () => {
    const EVALUATION = path.join(BACKEND, 'evaluation') + path.sep;
    for (const e of DETECTION_ENTRIES().filter(f => f !== FAIRNESS_CLI)) expect([...closure(e)].filter(f => f.startsWith(EVALUATION)), path.relative(BACKEND, e)).toEqual([]);
  });
  it('the fairness command reaches the flag parser and nothing else of the evaluation, and no module imports it', () => {
    expect([...closure(FAIRNESS_CLI)].map(f => path.relative(BACKEND, f)).filter(f => f.startsWith('evaluation/'))).toEqual(['evaluation/safety/classifier/cli-args.js']);
    expect(DETECTION_ENTRIES().filter(f => f !== FAIRNESS_CLI && closure(f).has(FAIRNESS_CLI))).toEqual([]);
  });
  it('the committed held-out report reaches the page and the rule card, and nothing that scores, drafts, proposes or decides', () => {
    const NOT_PRODUCTION = ['coverage', 'evaluation'].map(d => path.join(BACKEND, d));
    const files = listSourceFiles(BACKEND, { exclude: NOT_PRODUCTION }).filter(f => /\.m?js$/.test(f));
    const importers = new Map();
    for (const f of files) for (const s of findImports(readFileSync(f, 'utf8'))) { const to = resolveImport(f, s); if (to) { const key = /\.m?js(on)?$/.test(to) ? to : `${to}.js`; importers.set(key, [...(importers.get(key) ?? []), f]); } }
    const reachedBy = (target) => { const seen = new Set(); const visit = (f) => { for (const by of importers.get(f) ?? []) if (!seen.has(by)) { seen.add(by); visit(by); } }; visit(path.join(BACKEND, target)); return [...seen].map(f => path.relative(BACKEND, f)).sort(); };
    const CARD = ['gateway/server.js', 'services/kya/governance/extension.js', 'services/kya/governance/fairness-cli.js'];
    expect(reachedBy('services/kya/governance/rule-card.js')).toEqual(CARD);
    expect(reachedBy('services/kya/liability/evaluation-report.js')).toEqual([...CARD, 'services/kya/api.js', 'services/kya/governance/rule-card.js'].sort());
    const naming = (re) => files.filter(f => re.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f));
    expect(naming(/\breadCommitted\b/)).toEqual(['services/kya/benchmark-reports.js', 'services/kya/liability/evaluation-report.js']);
    expect(naming(REPORT_NAME)).toEqual(['services/kya/benchmark-reports.js', 'services/kya/liability/evaluation-report.js']);
    expect(naming(REPORTS_FOLDER)).toEqual(['services/kya/benchmark-reports.js']);
    expect(files.filter(f => /\bREPORTS_DIR\b/.test(readFileSync(f, 'utf8')) && [...findImports(readFileSync(f, 'utf8'))].some(s => isTarget(resolveImport(f, s) || '', path.join(BACKEND, 'services/kya/benchmark-reports.js')))).map(f => path.relative(BACKEND, f))).toEqual(['services/kya/liability/evaluation-report.js']);
    expect(naming(/kya-friendly-fraud/)).toEqual(['services/kya/benchmark-reports.js']);   // nor does anybody read the file by itself
    // an import whose target is not written there cannot be followed: these two are known (one is a method called import)
    expect(naming(/\bimport\s*\(\s*(?!['"`])|\bimport\s*\(\s*`[^`]*\$\{/)).toEqual(['agents/core/agent-orchestrator.js', 'agents/core/chain-of-thought.js']);
  });
  it('self-test: the report is seen by its constant and its folder by its path, however it is put together', () => {
    for (const s of ["import { LIABILITY_REPORT } from './benchmark-reports.js'", 'reports.LIABILITY_REPORT']) expect(s).toMatch(REPORT_NAME);
    for (const s of ["'../../evaluation/kya/reports/'", "path.join(BACKEND, 'evaluation', 'kya', 'reports')", '`${EVAL}/kya/reports`']) expect(s).toMatch(REPORTS_FOLDER);
    expect("'../../evaluation/ato/reports/benchmark'").not.toMatch(REPORTS_FOLDER);
  });
  it('self-test: an import is found in every form it can be written', () => {
    expect(findImports("import a from './a.js'; import './b.js'; await import(`./c.js`); await import( './d.js'); export * from \"./e.js\"; require('./f.js')")).toEqual(['./a.js', './b.js', './c.js', './d.js', './e.js', './f.js']);
  });
  it('no KYA file (simulator and evaluation included) reaches Payments or ATO ground truth or names their tables', () => {
    const all = [...listSourceFiles(path.join(BACKEND, 'services/kya')), ...listSourceFiles(path.join(BACKEND, 'evaluation/kya'))];
    for (const f of all) expect([...closure(f)].filter(x => OTHER_GT.some(g => isTarget(x, g))), path.relative(BACKEND, f)).toEqual([]);
    expect(all.filter(f => /pay_ground_truth|ato_ground_truth/.test(readFileSync(f, 'utf8')))).toEqual([]);
  });
  it('self-test: the simulator CLI reaches the ground truth and the runner, and of the evaluation only the flag parser and the seeded generator', () => {
    const reached = [...closure(path.join(SIM, 'cli.js'))].map(f => path.relative(BACKEND, f));
    for (const f of ['ground-truth-store.js', 'runner.js', 'agent-client.js', 'analyst-client.js', 'cleanup.js', 'plan.js']) expect(reached).toContain(`services/kya/simulator/${f}`);
    expect(reached.filter(f => f.startsWith('evaluation/'))).toEqual(['evaluation/safety/classifier/cli-args.js', 'evaluation/safety/classifier/augment.js']);   // augment.js: the seeded generator, through the ATO simulator's rng.js
  });
});
