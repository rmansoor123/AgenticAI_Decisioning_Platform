// backend/evaluation/kya/floor-eval.js — the K1 cryptographic floor (spec §1, §11; plan K1 R11, ruling 20): every attack
// request is refused (never `verified`), in its expected class and for its expected reason (meetsExpectedCode); benign
// requests (lookalikes included) verify; malicious-operator requests are reported apart. Seeds 3011-3016 (KYA_FLOOR_SEEDS)
// run only as a whole, at 20 minutes, and write the report ONCE (reports/kya-floor-3011-3016.json, flag 'wx'); any other
// allowed seed runs without writing. Nothing passes by absence: a step without a usable outcome (missing, skipped, no
// answer, an answer that is no verdict, too late), a step without a label, an answer whose request row is missing or says
// something else, a row without an answer, a missing attack kind or a failed analyst review is a problem, and with a problem
// the run throws floor_eval_incomplete and writes nothing. Reserved seeds (calibration / held-out of K2-K4) are refused.
import { existsSync, writeFileSync, mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { planRun } from '../../services/kya/simulator/plan.js';
import { compareWithRows, scoreOutcomes, rateOf, sum } from '../../services/kya/simulator/score.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { replayKyaPlan } from './replay.js';
import { KYA_FLOOR_SEEDS, KYA_EVAL_ANCHOR, assertK1Seed } from './seeds.js';

export { scoreOutcomes, problemCounts } from '../../services/kya/simulator/score.js';   // one scorer: the CLI and the live floor use it too
export const FLOOR_REPORT = new URL('./reports/kya-floor-3011-3016.json', import.meta.url);
export const FLOOR_VERSION = 'kya-floor-v1';
export const FLOOR_MINUTES = 20;
const MAX_ROWS = 200000;
const fault = (code, message = code) => Object.assign(new Error(message), { code });
const isFloorSet = (seeds) => seeds.length === KYA_FLOOR_SEEDS.length && seeds.every((s, i) => s === KYA_FLOOR_SEEDS[i]);

/** Written once: an existing file is never replaced. */
export function writeReportOnce(reportFile, report) {
  try { writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' }); } catch (err) { throw err.code === 'EEXIST' ? fault('floor_report_exists') : err; }
}

export async function runFloorEvaluation({ seeds = KYA_FLOOR_SEEDS, write = isFloorSet(seeds), reportFile = FLOOR_REPORT, minutes = FLOOR_MINUTES } = {}) {
  // every refusal comes before the first plan
  if (!Array.isArray(seeds) || seeds.length === 0 || new Set(seeds).size !== seeds.length) throw fault('seeds_invalid');
  for (const s of seeds) assertK1Seed(s);
  if (write && !isFloorSet(seeds)) throw fault('write_requires_floor_seeds');
  if (!write && seeds.some(s => KYA_FLOOR_SEEDS.includes(s))) throw fault('floor_seeds_run_once');   // a look before the one run would undo it
  if (write && minutes !== FLOOR_MINUTES) throw fault('write_requires_20_minutes');
  if (write && existsSync(reportFile)) throw fault('floor_report_exists');
  if (write) mkdirSync(path.dirname(reportFile instanceof URL ? fileURLToPath(reportFile) : reportFile), { recursive: true });   // before the run: its result could not be repeated
  const perSeed = [];
  const latencies = [];
  for (const seed of seeds) {
    const plan = planRun({ runId: `KEVAL-${seed}`, seed, minutes });
    const r = await replayKyaPlan(plan, { anchorMs: Date.parse(KYA_EVAL_ANCHOR) });
    const log = await r.stores.requests.listSince('2000-01-01T00:00:00.000Z', MAX_ROWS);
    const { outcomes, found } = compareWithRows(r.outcomes, log.rows);
    if (r.analyst.failed > 0) found.push('run:analyst_review_failed');
    if (log.truncated) found.push('run:request_log_incomplete');
    const s = scoreOutcomes(plan, outcomes, { found });
    if (s.problems.length) {   // what got through comes first: it must not hide behind the reason the run is incomplete
      const late = s.problems.filter(p => p.includes(':attack_verified_late:'));
      const shown = [...late, ...s.problems.filter(p => !late.includes(p)).slice(0, 5)];
      throw fault('floor_eval_incomplete', `floor_eval_incomplete: seed ${seed}: ${shown.join(', ')} (${s.problems.length} problems, accepted attacks: ${s.acceptedAttacks})`);
    }
    latencies.push(...log.rows.map(x => x.verifyMs));
    perSeed.push({ seed, steps: plan.counts.steps, attacksSent: sum(Object.values(s.attacks), a => a.sent), acceptedAttacks: s.acceptedAttacks, allExpected: s.allExpected, benignSent: s.benign.sent, benignVerified: s.benign.verified, maliciousOperatorSent: s.malicious.sent, maliciousOperatorVerified: s.malicious.verified, analyst: r.analyst, verifyMs: r.verifierStatus.verifyMs, detail: s });
  }
  const total = Object.fromEntries(['attacksSent', 'acceptedAttacks', 'benignSent', 'benignVerified'].map(k => [k, sum(perSeed, p => p[k])]));
  const report = {
    version: FLOOR_VERSION, seeds, minutes, anchor: KYA_EVAL_ANCHOR, generatedAt: new Date().toISOString(),
    floorHeld: perSeed.every(p => p.detail.floorHeld), allExpected: perSeed.every(p => p.allExpected), total: { ...total, benignVerifiedRate: rateOf(total.benignVerified, total.benignSent) },
    verifyMs: percentiles(latencies), perSeed,
    limitations: [
      'Simulated agents, operators and principals only: the floor proves the verifier refuses the simulator\'s K1 attack templates, not every real-world attack.',
      'Offline replay: in-memory db, memory nonce store and rate limiter on a virtual clock; the live run (Postgres, Redis, the gateway) is measured separately.',
      'Signature vectors are self-generated (not RFC-verified); no external standard conformance is claimed.',
      'Malicious operators that pass KYB shop in scope and verify: K1 has no behaviour detection (K2/K3).'
    ]
  };
  if (write) writeReportOnce(reportFile, report);
  return report;
}
