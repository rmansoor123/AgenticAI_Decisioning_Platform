// backend/evaluation/kya/floor-eval.js — the K1 cryptographic floor (spec §1, §11; plan K1 R11, ruling 20): every attack
// request is refused (never `verified`), in its expected class and for its expected reason (meetsExpectedCode); benign
// requests (lookalikes included) verify; malicious-operator requests are reported apart. Seeds 3011-3016 (KYA_FLOOR_SEEDS)
// run only as a whole, at 20 minutes, and write the report ONCE (reports/kya-floor-3011-3016.json, flag 'wx'); any other
// allowed seed runs without writing. Nothing passes by absence: a step without a usable outcome (missing, skipped, no
// answer, an answer that is no verdict, too late), a step without a label, a missing attack kind or a failed analyst review
// is a problem, and with a problem the run throws floor_eval_incomplete and writes nothing. Reserved seeds (calibration /
// held-out of K2-K4) are refused.
import { existsSync, writeFileSync, mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { planRun, expectedOf, meetsExpectedCode, ATTACKS, LOOKALIKES, EXPECTED_CODE } from '../../services/kya/simulator/plan.js';
import { answerClass, outcomeProblem } from '../../services/kya/simulator/runner.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { replayKyaPlan } from './replay.js';
import { KYA_FLOOR_SEEDS, KYA_EVAL_ANCHOR, assertK1Seed } from './seeds.js';

export const FLOOR_REPORT = new URL('./reports/kya-floor-3011-3016.json', import.meta.url);
export const FLOOR_VERSION = 'kya-floor-v1';
export const FLOOR_MINUTES = 20;
const MAX_ROWS = 200000;
const IN_PROCESS_STEPS = ['enroll', 'analyst_review'];   // no request, so no label
const fault = (code, message = code) => Object.assign(new Error(message), { code });
/** 4 decimals; below 1 it never rounds up to 1. */
const rateOf = (part, whole) => (whole === 0 ? null : part === whole ? 1 : Math.min(0.9999, Math.round((part / whole) * 10000) / 10000));
const isFloorSet = (seeds) => seeds.length === KYA_FLOOR_SEEDS.length && seeds.every((s, i) => s === KYA_FLOOR_SEEDS[i]);
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
/** How often each reason occurs in a list of `<where>:<reason>` problems. */
export const problemCounts = (problems) => problems.reduce((t, p) => { const reason = p.slice(p.indexOf(':') + 1); return { ...t, [reason]: (t[reason] || 0) + 1 }; }, {});

/** What the labels themselves lack: a request without a label, a label given twice, an attack kind that is not there. */
function labelProblems({ steps = [], labels }, outcomes) {
  const problems = [];
  const labelled = new Set();
  for (const l of labels) { if (labelled.has(l.stepId)) problems.push(`${l.stepId}:label_duplicate`); labelled.add(l.stepId); }
  const requests = new Set([...steps.filter(s => !IN_PROCESS_STEPS.includes(s.kind)).map(s => s.stepId), ...outcomes.map(o => o.stepId)]);
  for (const id of requests) if (!labelled.has(id)) problems.push(`${id}:label_missing`);
  for (const kind of ATTACKS) if (labels.filter(l => l.class === 'attack' && l.kind === kind).length < 2) problems.push(`run:attack_kind_missing_${kind}`);   // every plan has each at least twice
  if (!labels.some(l => l.class === 'benign')) problems.push('run:benign_missing');
  return problems;
}
/** An attack label must name a known attack and one of its codes: otherwise nothing says what its refusal has to show. */
function attackLabelProblem(l) {
  if (!ATTACKS.includes(l.kind)) return 'attack_unknown';
  return [EXPECTED_CODE[l.kind]].flatMap(c => (typeof c === 'string' ? c : Object.values(c))).includes(l.expectedCode) ? null : 'expected_code_missing';
}

/** `plan` needs its labels (the live floor has nothing else). `found`: problems the caller already knows of. */
export function scoreOutcomes(plan, outcomes, { found = [] } = {}) {
  const problems = [...found, ...labelProblems(plan, outcomes)];
  const byStep = new Map();
  for (const o of outcomes) { if (byStep.has(o.stepId)) problems.push(`${o.stepId}:outcome_duplicate`); byStep.set(o.stepId, o); }
  const counts = () => ({ sent: 0, verified: 0, unverified: 0, invalid: 0, refused: 0 });
  const attacks = Object.fromEntries(ATTACKS.map(a => [a, { ...counts(), expected: expectedOf(a), expectedMet: 0, codes: {} }]));
  const benign = { ...counts(), byLookalike: Object.fromEntries(['normal', 'apply', ...LOOKALIKES].map(k => [k, { sent: 0, verified: 0 }])), refusedCodes: {} };
  const malicious = { ...counts(), byKind: {} };
  const tally = (into, codes) => { for (const code of codes) into[code] = (into[code] || 0) + 1; };
  const group = (into, kind, c) => { const g = into[kind] ?? (into[kind] = { sent: 0, verified: 0 }); g.sent++; if (c === 'verified') g.verified++; };
  for (const l of plan.labels) {
    const o = byStep.get(l.stepId);
    const problem = outcomeProblem(o) ?? (l.class === 'attack' ? attackLabelProblem(l) : ['benign', 'malicious_operator'].includes(l.class) ? null : 'label_class_unknown');
    if (problem) { problems.push(`${l.stepId}:${problem}`); continue; }
    const c = answerClass(o);
    if (l.class === 'attack') {
      const a = attacks[l.kind];
      a.sent++; a[c]++;
      if (c === a.expected && meetsExpectedCode(l, o.codes)) a.expectedMet++;
      tally(a.codes, o.codes);
    } else if (l.class === 'benign') {
      benign.sent++; benign[c]++;
      group(benign.byLookalike, l.kind, c);
      if (c !== 'verified') tally(benign.refusedCodes, o.codes);
    } else {
      malicious.sent++; malicious[c]++;
      group(malicious.byKind, l.kind, c);
    }
  }
  const all = Object.values(attacks);
  const complete = problems.length === 0;
  const acceptedAttacks = sum(all, a => a.verified);
  return {
    problems, attacks, benign, malicious, acceptedAttacks,
    floorHeld: complete && acceptedAttacks === 0,
    allExpected: complete && all.every(a => a.sent > 0 && a.expectedMet === a.sent),
    benignVerifiedRate: rateOf(benign.verified, benign.sent)
  };
}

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
    const found = [];
    if (r.analyst.failed > 0) found.push('run:analyst_review_failed');
    if (log.truncated || log.rows.length !== r.outcomes.filter(o => o.requestId).length) found.push('run:request_log_incomplete');
    const s = scoreOutcomes(plan, r.outcomes, { found });
    if (s.problems.length) throw fault('floor_eval_incomplete', `floor_eval_incomplete: seed ${seed}: ${s.problems.slice(0, 5).join(', ')}`);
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
