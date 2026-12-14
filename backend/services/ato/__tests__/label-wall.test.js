// R3 / spec §4 label wall: ground truth is never visible to detection code. Only the simulator (writer) and, from ATO-4,
// backend/ml-training/ato/ and backend/evaluation/ato/ may use the ground-truth module.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const GT = path.join(BACKEND, 'services/ato/simulator/ground-truth-store.js');
const SIM = path.join(BACKEND, 'services/ato/simulator');
// tables.js only lists table names for the missing-migration check; it reads nothing.
const TABLE_NAME_ALLOWED = new Set([path.join(BACKEND, 'services/ato/tables.js')]);
// Detection entry points (plan-writer ruling 8), the boot wiring that starts them (runtime.js imports nothing; the direct
// scan covers it) and the security API that serves their output (Task 10).
const DETECTION_ENTRIES = ['services/ato/watch.js', 'services/ato/ingestion.js', 'services/ato/scoring.js', 'services/ato/signals.js', 'services/ato/boot.js', 'services/ato/api.js', 'services/ato/overview.js', 'services/ato/benchmark-reports.js',
  'services/ato/kill-chain.js', 'services/ato/policies/ato-pack.js', 'services/ato/decide.js', 'services/ato/executor.js',
  'services/ato/payout-holds.js', 'services/ato/prevention.js', 'services/ato/review.js', 'services/ato/evaluate.js', 'services/ato/action-store.js',
  // final fix m3: the detection-side agent modules (agents/core/private-scope.js imports only node:async_hooks and is in
  // the agent's closure)
  'services/ato/constants.js', 'agents/specialized/session-timeline.js', 'agents/specialized/ato-detection-agent.js',
  // ATO-3: recovery and notification modules (the simulated verifier is simulator-side and injected by the gateway)
  'services/ato/settlement.js', 'services/ato/recovery/service.js', 'services/ato/recovery/case-store.js', 'services/ato/recovery/views.js', 'services/ato/recovery-api.js',
  'services/ato/notifications/notifier.js', 'services/ato/notifications/store.js', 'services/ato/notifications/templates.js', 'services/ato/notifications/transport.js', 'services/ato/notifications/recipients.js', 'services/ato/notifications/mailpit.js',
  'agents/core/account-security/recovery-machine.js', 'agents/core/account-security/delivery-queue.js', 'agents/core/account-security/infra-hash.js', 'agents/core/account-security/infra-counters.js', 'agents/core/account-security/infra-edges.js', 'services/ato/campaigns/config.js', 'services/ato/campaigns/hash-key.js', 'services/ato/campaigns/redis-counter-store.js', 'services/ato/campaigns/store.js', 'services/ato/campaigns/kinds.js', 'services/ato/campaigns/detect.js', 'services/ato/campaigns/neo4j-graph.js', 'services/ato/campaigns/service.js', 'services/ato/campaigns/boost.js',
  'services/ato/model/model-meta.js', 'services/ato/model/model-scorer.js', 'services/ato/model/blend.js', 'agents/core/account-security/model-vector.js', 'agents/core/account-security/inference-client.js', 'agents/core/account-security/drift.js',
  // ATO-4 Task 12: governance (fairness source, coverage, extension, model card)
  'services/ato/governance/fairness-source.js', 'services/ato/governance/coverage-ato.js', 'services/ato/governance/extension.js', 'services/ato/model/card.js'].map(p => path.join(BACKEND, p));
const TABLE = 'ato_ground_truth';

/** F1: the table-name check as one helper, so the self-test exercises the exact predicate the scan uses. */
const namesGroundTruthTable = (src) => String(src).includes(TABLE);

const scanned = () => [...listSourceFiles(path.join(BACKEND, 'agents')), ...listSourceFiles(path.join(BACKEND, 'services/ato'), { exclude: [SIM] })];
const isGt = (to) => to === GT || to === GT.replace(/\.js$/, '');
const directViolations = (files) => files.flatMap(f => findImports(readFileSync(f, 'utf8')).filter(s => isGt(resolveImport(f, s))).map(s => `${path.relative(BACKEND, f)} -> ${s}`));
function closure(entry) {
  const seen = new Set();
  const visit = (f) => {
    if (seen.has(f) || !existsSync(f)) return;
    seen.add(f);
    for (const spec of findImports(readFileSync(f, 'utf8'))) {
      const to = resolveImport(f, spec);
      if (to) visit(to.endsWith('.js') || to.endsWith('.json') ? to : `${to}.js`);
    }
  };
  visit(entry);
  return seen;
}

describe('label wall', () => {
  it('the ground-truth module is where the wall expects it', () => {
    expect(existsSync(GT)).toBe(true);
    expect(readFileSync(GT, 'utf8')).toContain("export const GROUND_TRUTH_TABLE = 'ato_ground_truth'");
  });
  it('scans agents/** and services/ato/** (simulator excluded)', () => {
    const files = scanned();
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(path.join(BACKEND, 'services/ato/ingestion.js'));
    expect(files.some(f => f.startsWith(SIM + path.sep))).toBe(false);
  });
  it('no scanned module imports the ground-truth module', () => {
    expect(directViolations(scanned())).toEqual([]);
  });
  it('no scanned module names the ground-truth table', () => {
    expect(scanned().filter(f => !TABLE_NAME_ALLOWED.has(f) && namesGroundTruthTable(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f))).toEqual([]);
  });
  it('the detection entry points do not reach it even transitively', () => {
    for (const e of DETECTION_ENTRIES) {
      expect(existsSync(e), path.relative(BACKEND, e)).toBe(true);
      const reach = closure(e);
      // the chain is really walked (not vacuous): an entry with imports reaches more than itself. An import-free leaf
      // (policies/ato-pack.js) has a closure of exactly itself, so it can never reach the ground-truth module.
      // only relative imports are followed (a bare package such as a lazily imported nodemailer is not part of the closure)
      const hasImports = findImports(readFileSync(e, 'utf8')).some(spec => resolveImport(e, spec));
      if (hasImports) expect(reach.size, path.relative(BACKEND, e)).toBeGreaterThan(1);
      else expect(reach.size, path.relative(BACKEND, e)).toBe(1);
      expect([...reach].filter(isGt)).toEqual([]);
    }
  });
  it('no detection entry reaches the simulator step-up responder (it reads labels)', () => {
    const responder = path.join(SIM, 'step-up-responder.js');
    expect(existsSync(responder)).toBe(true);
    for (const e of DETECTION_ENTRIES) expect([...closure(e)].filter(f => f === responder)).toEqual([]);
  });
  it('self-test: the wall detects an import and a table read', () => {
    const fake = path.join(BACKEND, 'agents/specialized/fake.js');
    expect(findImports("import { GroundTruthStore } from '../../services/ato/simulator/ground-truth-store.js';").some(s => isGt(resolveImport(fake, s)))).toBe(true);
    expect(findImports("import { x } from './ingestion.js';").some(s => isGt(resolveImport(fake, s)))).toBe(false);
    // F1: the table predicate is not vacuous — it fires on a read of the table and stays silent on other tables.
    expect(namesGroundTruthTable("await db.getAll('ato_ground_truth')")).toBe(true);
    expect(namesGroundTruthTable('db.query("ato_ground_truth", "data->>\'runId\' = ?", [id])')).toBe(true);
    expect(namesGroundTruthTable("await db.getAll('auth_events')")).toBe(false);
    expect(namesGroundTruthTable("// ground truth stays behind the wall\nconst t = 'ato_ground';")).toBe(false);
    // and the real ground-truth module itself would be caught by it.
    expect(namesGroundTruthTable(readFileSync(GT, 'utf8'))).toBe(true);
    expect([...closure(path.join(SIM, 'plan.js'))].some(isGt)).toBe(true);   // the simulator itself does reach it
  });
});
