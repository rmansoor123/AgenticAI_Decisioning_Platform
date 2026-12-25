// plan K1 R2 / ruling 2: Payments behaviour cannot change through KYA — no KYA module (tests included) imports Payments code
// and no Payments module imports KYA code. The gateway composes both and is the only file allowed to import each.
// plan K3 R1 / ruling S5: the one exception is ALLOWED, exact file-to-file pairs from KYA to Payments. A pair no file uses yet
// may stay; any other import fails. The other direction has no exception.
// plan K4 Task 5: the friendly-fraud evaluation files disputes with Payments' real services: K4_PAIRS, each of them in use.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readdirSync, readFileSync, statSync, existsSync } from 'fs';
import { BACKEND, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const KYA = ['services/kya', 'agents/core/agent-identity', 'evaluation/kya'].map(d => path.join(BACKEND, d));
const PAY = ['services/payments', 'agents/core/payment-risk', 'evaluation/payments'].map(d => path.join(BACKEND, d));
const under = (p, dirs) => dirs.some(d => p === d || p.startsWith(d + path.sep));
function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (n === 'node_modules') continue;
    if (statSync(p).isDirectory()) walk(p, out); else if (/\.(m?js|json)$/.test(n)) out.push(p);
  }
  return out;
}
const importsOf = (f, source, to) => findImports(source).map(s => resolveImport(f, s)).filter(x => x && under(x, to)).map(x => `${path.relative(BACKEND, f)} -> ${path.relative(BACKEND, x)}`);
const hits = (from, to) => from.flatMap(dir => walk(dir)).flatMap(f => importsOf(f, readFileSync(f, 'utf8'), to));

const FF = 'evaluation/kya/friendly-fraud';
const PAIRED_TEST = 'evaluation/kya/__tests__/paired-decision.test.js';
const DISPUTES = 'services/payments/disputes';
const K4_PAIRS = Object.freeze([
  `${FF}/paired-decision.js -> agents/core/payment-risk/representment.js`,
  `${FF}/episode.js -> agents/core/payment-risk/representment.js`,
  `${FF}/episode.js -> ${DISPUTES}/dispute-ingestion.js`,
  `${FF}/episode.js -> ${DISPUTES}/dispute-service.js`,
  `${FF}/episode.js -> ${DISPUTES}/evidence.js`,
  `${FF}/episode.js -> ${DISPUTES}/evidence-config.js`,
  `${FF}/episode.js -> ${DISPUTES}/stores.js`,
  `${FF}/episode.js -> ${DISPUTES}/losses.js`,
  `${FF}/episode.js -> ${DISPUTES}/ledger-adapter.js`,
  `${FF}/episode.js -> ${DISPUTES}/agent-dispute-view.js`,
  `${FF}/episode.js -> services/payments/simulator/issuer-decision.js`,
  `${FF}/episode.js -> evaluation/payments/memory-ledger.js`,
  `${PAIRED_TEST} -> ${DISPUTES}/evidence.js`,
  `${PAIRED_TEST} -> ${DISPUTES}/evidence-config.js`,
  `${PAIRED_TEST} -> services/payments/simulator/issuer-decision.js`
]);
const ALLOWED = Object.freeze([
  ...K4_PAIRS,
  'services/kya/behaviour/counters.js -> agents/core/payment-risk/velocity-counters.js',
  'evaluation/kya/farm-eval.js -> evaluation/payments/paid-ledger.js',
  'evaluation/kya/farm-eval.js -> evaluation/payments/intelligence-eval.js',
  'evaluation/kya/benchmark.js -> evaluation/payments/paid-ledger.js',
  'evaluation/kya/benchmark.js -> evaluation/payments/intelligence-eval.js',
  'evaluation/kya/replay.js -> services/payments/ingestion.js'
]);
const notAllowed = (found) => found.filter(h => !ALLOWED.includes(h));

describe('Payments and KYA are separate', () => {
  it('scans real files on both sides (not vacuous)', () => {
    expect(KYA.flatMap(d => walk(d)).length).toBeGreaterThan(10);
    expect(PAY.flatMap(d => walk(d)).length).toBeGreaterThan(50);
  });
  it('no KYA file imports Payments code outside the named pairs', () => expect(notAllowed(hits(KYA, PAY))).toEqual([]));
  it('the allow-list is exactly the pairs of R1, S5 and K4', () => {
    expect(ALLOWED.filter(p => !K4_PAIRS.includes(p)).sort()).toEqual([
      ...['benchmark', 'farm-eval'].flatMap(f => ['intelligence-eval', 'paid-ledger'].map(p => `evaluation/kya/${f}.js -> evaluation/payments/${p}.js`)),
      'evaluation/kya/replay.js -> services/payments/ingestion.js', 'services/kya/behaviour/counters.js -> agents/core/payment-risk/velocity-counters.js'
    ]);
    // K4: two files of the evaluation and one test, only to what the plan names, and no pair that nothing uses.
    const used = hits(KYA, PAY);
    for (const pair of K4_PAIRS) {
      expect(pair).toMatch(/^evaluation\/kya\/(friendly-fraud\/(paired-decision|episode)\.js|__tests__\/paired-decision\.test\.js) -> (agents\/core\/payment-risk\/representment\.js|services\/payments\/disputes\/[a-z-]+\.js|services\/payments\/simulator\/issuer-decision\.js|evaluation\/payments\/memory-ledger\.js)$/);
      expect(used).toContain(pair);
    }
    expect(K4_PAIRS.length).toBe(15);
  });
  it('a planted import fails: another target, or an allowed target from another file', () => {
    const planted = (file, spec) => notAllowed(importsOf(path.join(BACKEND, file), `import x from '${spec}';`, PAY));
    expect(planted('services/kya/behaviour/counters.js', '../../../agents/core/payment-risk/velocity-counters.js')).toEqual([]);
    expect(planted('services/kya/behaviour/counters.js', '../../../agents/core/payment-risk/hashing.js')).toHaveLength(1);
    expect(planted('services/kya/behaviour/observer.js', '../../../agents/core/payment-risk/velocity-counters.js')).toHaveLength(1);
    expect(planted('evaluation/kya/replay.js', '../../services/payments/scoring.js')).toHaveLength(1);
    expect(planted('evaluation/kya/friendly-fraud/episode.js', '../../../services/payments/scoring.js')).toHaveLength(1);
    expect(planted('evaluation/kya/friendly-fraud/metrics.js', '../../../agents/core/payment-risk/representment.js')).toHaveLength(1);
    expect(planted('services/kya/liability/service.js', '../../../agents/core/payment-risk/representment.js')).toHaveLength(1);
    expect(planted('agents/core/agent-identity/farm-detect.js', '../payment-risk/velocity-counters.js')).toHaveLength(1);
  });
  it('no Payments file imports KYA code', () => expect(hits(PAY, KYA)).toEqual([]));
});
