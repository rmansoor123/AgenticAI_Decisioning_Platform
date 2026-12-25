// backend/services/kya/simulator/score.js — how a run is scored, once for all. What the simulator was answered is compared with
// the request rows one by one (compareWithRows), then scored (scoreOutcomes). The simulator CLI and the live floor read both
// sides back from the stored run (scoreStoredRun); the offline floor evaluation has the answers of its replay and reads the
// rows from the replay's log. So the three cannot disagree. Nothing passes by absence: a step without a usable outcome, a
// missing label, a request row that is missing, differs or belongs to no answer, a late step or a failed analyst review is a
// problem, and a run with a problem is incomplete. The simulator may not import evaluation code, so this lives here.
import { expectedOf, meetsExpectedCode, ATTACKS, LOOKALIKES, EXPECTED_CODE } from './plan.js';
import { answerClass, outcomeProblem } from './runner.js';
import { GroundTruthStore } from './ground-truth-store.js';
import { RUN_READ_TIMEOUT_MS } from './cleanup.js';
import { createKyaStores } from '../stores.js';
import { withTimeout } from '../timeouts.js';
import { percentiles } from '../../../agents/core/account-security/stats.js';

const IN_PROCESS_STEPS = ['enroll', 'analyst_review'];   // no request, so no label
const LAG_PROBLEMS = ['lag_exceeded', 'lag_unrecorded'];
/** The verifier bounds its wait for the log write, not the write: a row may land just after the last answer. The CLI, which
 *  scores right after the run, waits this long once before it calls a row missing. */
export const LOG_SETTLE_MS = 2000;
/** 4 decimals; below 1 it never rounds up to 1. */
export const rateOf = (part, whole) => (whole === 0 ? null : part === whole ? 1 : Math.min(0.9999, Math.round((part / whole) * 10000) / 10000));
export const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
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

/** An attack is accepted if the simulator was answered `verified` or the stored request row says so (`o.rowVerified`), whatever
 *  else is wrong with its step. One exception: `rotated_out_key` when the rotation itself was late. The overlap counts from the
 *  rotation's arrival, so the old key may still be good when the attack comes. An attack's own lateness excuses nothing: an
 *  expired key stays expired, a used nonce used and an old signature old; one created 30 s ahead becomes acceptable only after
 *  25 s on its way, longer than the transport waits.
 *  `verifiedLate`: per kind, the attacks that verified on a late step (or one without a recorded lag) or after a late rotation;
 *  each is a problem of its own (attack_verified_late:<kind>).
 *  `o.rowProblem`: the stored row is missing or contradicts the answer. A benign request then counts as sent, not as verified.
 *  `plan` needs its labels (the live floor has nothing else). `found`: problems the caller already knows of. */
export function scoreOutcomes(plan, outcomes, { found = [] } = {}) {
  const problems = [...found, ...labelProblems(plan, outcomes)];
  const byStep = new Map();
  for (const o of outcomes) { if (byStep.has(o.stepId)) problems.push(`${o.stepId}:outcome_duplicate`); byStep.set(o.stepId, o); }
  const counts = () => ({ sent: 0, verified: 0, unverified: 0, invalid: 0, refused: 0 });
  const attacks = Object.fromEntries(ATTACKS.map(a => [a, { ...counts(), accepted: 0, expected: expectedOf(a), expectedMet: 0, codes: {} }]));
  const benign = { ...counts(), byLookalike: Object.fromEntries(['normal', 'apply', ...LOOKALIKES].map(k => [k, { sent: 0, verified: 0 }])), refusedCodes: {} };
  const malicious = { ...counts(), byKind: {} };
  const verifiedLate = {};
  let acceptedAttacks = 0;
  const tally = (into, codes) => { for (const code of codes) into[code] = (into[code] || 0) + 1; };
  const group = (into, kind, c) => { const g = into[kind] ?? (into[kind] = { sent: 0, verified: 0 }); g.sent++; if (c === 'verified') g.verified++; };
  const wasLate = (o) => Number.isFinite(o?.lagMs) && Number.isFinite(o.lagLimitMs) && o.lagMs >= o.lagLimitMs;
  for (const l of plan.labels) {
    const o = byStep.get(l.stepId);
    const problem = outcomeProblem(o) ?? (l.class === 'attack' ? attackLabelProblem(l) : ['benign', 'malicious_operator'].includes(l.class) ? null : 'label_class_unknown');
    for (const p of [problem, o?.rowProblem]) if (p) problems.push(`${l.stepId}:${p}`);
    if (l.class === 'attack' && (o?.verdict === 'verified' || o?.rowVerified)) {
      const excused = l.kind === 'rotated_out_key' && wasLate(byStep.get(l.afterStep));
      if (excused || LAG_PROBLEMS.includes(problem)) {
        problems.push(`${l.stepId}:attack_verified_late:${l.kind}`);
        tally(verifiedLate, [l.kind]);
      }
      if (!excused) {
        acceptedAttacks++;
        if (Object.hasOwn(attacks, l.kind)) attacks[l.kind].accepted++;
      }
    }
    if (!problem && o.rowProblem && l.class === 'benign') { benign.sent++; group(benign.byLookalike, l.kind, null); }
    if (problem || o.rowProblem) continue;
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
  return {
    problems, attacks, benign, malicious, acceptedAttacks, verifiedLate,
    floorHeld: complete && acceptedAttacks === 0,
    allExpected: complete && all.every(a => a.sent > 0 && a.expectedMet === a.sent),
    benignVerifiedRate: rateOf(benign.verified, benign.sent)
  };
}

/** 1: incomplete, nothing can be said; 0: no attack got through, each was refused for its own reason and every benign request
 *  verified; 2: anything else. */
export function exitCodeOf(s) {
  if (s.problems.length) return 1;
  return s.floorHeld && s.allExpected && s.benignVerifiedRate === 1 ? 0 : 2;
}
/** What the CLI and the live floor print of a score. */
export function summaryOf(s) {
  return {
    problems: problemCounts(s.problems), floorHeld: s.floorHeld, allExpected: s.allExpected, acceptedAttacks: s.acceptedAttacks, verifiedLate: s.verifiedLate,
    benign: { sent: s.benign.sent, verified: s.benign.verified, verifiedRate: s.benignVerifiedRate, refusedCodes: s.benign.refusedCodes }, malicious: s.malicious,
    attacks: Object.fromEntries(Object.entries(s.attacks).map(([k, a]) => [k, { sent: a.sent, verified: a.verified, accepted: a.accepted, expectedMet: a.expectedMet, codes: a.codes }]))
  };
}
/** The line for a run that does not exit 0 (null for one that does). */
export function failureOf(s, incomplete) {
  const code = exitCodeOf(s);
  if (code === 0) return null;
  // an accepted attack comes first: it must not hide behind the reason the run is incomplete
  if (code === 1) return `${incomplete}: ${s.acceptedAttacks ? `acceptedAttacks=${s.acceptedAttacks}, ` : ''}${Object.entries(problemCounts(s.problems)).map(([k, n]) => `${k}=${n}`).join(', ')}`;
  return `floor_not_met: acceptedAttacks=${s.acceptedAttacks}, allExpected=${s.allExpected}, benignVerifiedRate=${s.benignVerifiedRate}`;
}

/** The answers ({ stepId, requestId, status, verdict, codes, ... } or { stepId, skipped }) with what their request rows say:
 *  `rowVerified`, and `rowProblem` for a usable answer whose row is missing or says something else. Each row belongs to one
 *  answer; one that is left over is in `found`. */
export function compareWithRows(answers, rows) {
  const unread = new Map(rows.map(r => [r.requestId, r]));
  const outcomes = answers.map((o) => {
    const r = o.requestId ? unread.get(o.requestId) : null;
    unread.delete(o.requestId);
    const seen = { ...o, rowVerified: r?.verdict === 'verified' };
    const problem = outcomeProblem(o);
    if (problem && !LAG_PROBLEMS.includes(problem)) return seen;   // the simulator got no usable answer
    if (o.status === 413 && !o.requestId) return seen;   // answered before the verifier: never logged
    if (!r) return { ...seen, rowProblem: 'request_row_missing' };
    return r.httpStatus === o.status && r.verdict === o.verdict && String(r.codes) === String(o.codes) ? seen : { ...seen, rowProblem: 'request_row_differs' };
  });
  return { outcomes, found: [...unread.keys()].map(id => `${id}:request_unlabelled`) };
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Whether a label row says what the simulator knew: the answer's verdict (null: none), problem and codes, and the whole run's problems. */
const isComplete = (l) => isPlain(l.runProblems) && l.verdict !== undefined && (typeof l.problem === 'string' || (l.problem === null && Array.isArray(l.codes)));

/** What a stored run holds: its labels, its request rows, the answers on the labels compared with those rows, and what is wrong
 *  with the labels as a whole (`found`). `settle`: if a row is missing, awaited once before the rows are read again. */
export async function readStoredRun({ getDb, runId, settle = null }) {
  const labels = await withTimeout(new GroundTruthStore({ getDb }).listByRun(runId), RUN_READ_TIMEOUT_MS, 'kya_store_timeout');
  const readRows = () => createKyaStores({ getDb }).requests.listByRun(runId, { timeoutMs: RUN_READ_TIMEOUT_MS });
  let rows = await readRows();
  const logged = new Set(rows.map(r => r.requestId));
  if (settle && labels.some(l => l.requestId && !logged.has(l.requestId))) { await settle(); rows = await readRows(); }
  const found = [];
  if (!labels.length) found.push('run:labels_missing');
  else if (labels.some(l => l.runLabels !== labels.length)) found.push('run:labels_incomplete');
  if (!labels.every(isComplete)) found.push('run:run_fields_missing');
  // a label's `problem` is why the simulator got no usable answer; a late step has an answer, and its lag is on the label
  const answers = labels.map(l => ({ stepId: l.stepId, requestId: l.requestId, lagMs: l.lagMs, lagLimitMs: l.lagLimitMs, status: l.status, verdict: l.verdict, codes: l.codes ?? [], ...(l.problem && !LAG_PROBLEMS.includes(l.problem) ? { skipped: l.problem } : {}) }));
  const { outcomes, found: unlabelled } = compareWithRows(answers, rows);
  found.push(...unlabelled);
  return { labels, rows, outcomes, found };
}
/** `found` plus the problems the simulator reported (on its labels) that `shown` does not have: a failed analyst review. */
export function withRunProblems(labels, found, shown) {
  const counts = problemCounts(shown);
  const out = [...found];
  for (const [name, n] of Object.entries(labels.find(l => isPlain(l.runProblems))?.runProblems ?? {})) for (let i = counts[name] ?? 0; i < n; i++) out.push(`run:${name}`);
  return out;
}

/** A stored run: its kya_ground_truth labels (with what the simulator saw) joined to kya_requests by request id.
 *  `settle`: if a row is missing, awaited once before the rows are read again. */
export async function scoreStoredRun({ getDb, runId, settle = null }) {
  const { labels, rows, outcomes, found: first } = await readStoredRun({ getDb, runId, settle });
  const found = withRunProblems(labels, first, scoreOutcomes({ labels }, outcomes, { found: first }).problems);
  return { runId, labels: labels.length, ...scoreOutcomes({ labels }, outcomes, { found }), verifyMs: percentiles(rows.map(r => r.verifyMs)) };
}
