// R4 / ruling 15: payments ground truth is never visible to detection code; payments never reaches ATO ground truth.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const GT = path.join(BACKEND, 'services/payments/simulator/ground-truth-store.js');
const ATO_GT = path.join(BACKEND, 'services/ato/simulator/ground-truth-store.js');
const SIM = path.join(BACKEND, 'services/payments/simulator');
const TABLE = 'pay_ground_truth';
const TABLE_NAME_ALLOWED = new Set([path.join(BACKEND, 'services/payments/tables.js')]);
const DETECTION_ENTRIES = ['ingestion.js', 'scoring.js', 'history.js', 'ato-linkage.js', 'risk-events.js', 'stores.js', 'boot.js', 'runtime.js', 'constants.js', 'tables.js', 'hash-key.js', 'bins.js', 'mask.js', 'api.js', 'overview.js', 'status-view.js', 'policies/payments-pack.js', 'policies/register-pack.js', 'actions-config.js', 'action-store.js', 'executor.js', 'prevention.js', 'agent/review-context.js', 'agent/bounded-tools.js', 'agent/grey-review-agent.js', 'review.js', 'disputes/reasons.js', 'disputes/ids.js', 'disputes/ledger-adapter.js', 'disputes/stores.js', 'disputes/losses.js', 'disputes/risk-events.js', 'disputes/ato-loss-reader.js', 'disputes/loss-summary.js', 'disputes/case-sync.js', 'disputes/dispute-service.js', 'disputes/evidence-config.js', 'disputes/evidence.js', 'disputes/agent-dispute-view.js', 'disputes/drafter-prompt.js', 'disputes/drafter-client.js', 'disputes/drafter.js', 'disputes/dispute-ingestion.js', 'disputes/boot.js', 'disputes/views.js', 'disputes/overview.js', 'disputes/api.js', 'model/model-meta.js', 'model/model-scorer.js', 'model/card.js', 'campaigns/config.js', 'campaigns/keys.js', 'campaigns/counters.js', 'campaigns/hook.js', 'campaigns/store.js', 'campaigns/neo4j-graph.js', 'campaigns/service.js', 'governance/extension.js', 'governance/coverage-payments.js', 'governance/fairness-source.js', 'governance/fairness-cli.js', 'intelligence/api.js', 'intelligence/overview.js', 'intelligence/benchmark-reports.js']
  .map(f => path.join(BACKEND, 'services/payments', f))
  .concat(['features.js', 'context.js', 'scorer.js', 'score-event.js', 'event-schema.js', 'hashing.js', 'pan-guard.js', 'disputes.js', 'dispute-event.js', 'representment.js', 'model-vector.js', 'band-raise.js', 'campaign-ids.js', 'velocity-counters.js', 'campaign-detect.js'].map(f => path.join(BACKEND, 'agents/core/payment-risk', f)));

const scanned = () => [...listSourceFiles(path.join(BACKEND, 'agents')), ...listSourceFiles(path.join(BACKEND, 'services/payments'), { exclude: [SIM] })];
const isTarget = (to, target) => to === target || to === target.replace(/\.js$/, '');
const directHits = (files, target) => files.flatMap(f => findImports(readFileSync(f, 'utf8')).filter(s => isTarget(resolveImport(f, s), target)).map(s => `${path.relative(BACKEND, f)} -> ${s}`));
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

describe('payments label wall', () => {
  it('the ground-truth module is where the wall expects it', () => {
    expect(readFileSync(GT, 'utf8')).toContain("export const GROUND_TRUTH_TABLE = 'pay_ground_truth'");
  });
  it('scans agents/** and services/payments/** without the simulator (not vacuous)', () => {
    const files = scanned();
    expect(files).toContain(path.join(BACKEND, 'services/payments/ingestion.js'));
    expect(files.some(f => f.startsWith(SIM + path.sep))).toBe(false);
  });
  it('no scanned module imports the ground-truth module or names its table', () => {
    expect(directHits(scanned(), GT)).toEqual([]);
    expect(scanned().filter(f => !TABLE_NAME_ALLOWED.has(f) && readFileSync(f, 'utf8').includes(TABLE)).map(f => path.relative(BACKEND, f))).toEqual([]);
  });
  it('no scanned module imports anything under the simulator (ids, world, patterns ... can re-derive attacker ids)', () => {
    const hits = scanned().flatMap(f => findImports(readFileSync(f, 'utf8')).filter(s => { const to = resolveImport(f, s); return to && (to === SIM || to.startsWith(SIM + path.sep)); }).map(s => `${path.relative(BACKEND, f)} -> ${s}`));
    expect(hits).toEqual([]);
  });
  it('the detection entry points do not reach it, even transitively', () => {
    for (const e of DETECTION_ENTRIES) {
      expect(existsSync(e), path.relative(BACKEND, e)).toBe(true);
      expect([...closure(e)].filter(f => isTarget(f, GT) || f.startsWith(SIM + path.sep))).toEqual([]);
    }
    expect(closure(path.join(BACKEND, 'services/payments/ingestion.js')).size).toBeGreaterThan(10);   // the walk is real
  });
  it('no payments file (simulator included) reaches ATO ground truth or names its table', () => {
    const all = listSourceFiles(path.join(BACKEND, 'services/payments'));
    for (const f of all) expect([...closure(f)].filter(x => isTarget(x, ATO_GT)), path.relative(BACKEND, f)).toEqual([]);
    expect(all.filter(f => readFileSync(f, 'utf8').includes('ato_ground_truth'))).toEqual([]);
  });
  it('self-test: the simulator itself does reach the module', () => {
    expect([...closure(path.join(SIM, 'plan.js'))].some(f => isTarget(f, GT))).toBe(true);
  });
});
