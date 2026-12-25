// backend/evaluation/kya/verification-eval.js — the K2 evaluation (plan K2 Task 7): do the mandates hold, how often is a
// redirected agent noticed, and how often a benign checkout that resembles one. Offline and free. The held-out seeds run ONCE:
// every refusal comes before the first plan, the report is written with flag 'wx' before the caller can print a number, and an
// incomplete run gives no result. Any other allowed seed is a smoke run on the calibration texts: nothing is written.
// Every rate carries its counts and a Wilson 95 % interval; nothing measured is null. A weak detector is a result, not a failure:
// the only gates are `mandateHeld` and no accepted K1 attack.
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { safeErrorCode } from '../../services/kya/constants.js';
import { checkHijackConfig } from '../../services/kya/hijack.js';
import { simRunIdFor } from '../../services/kya/simulator/ids.js';
import { INJECTION_STYLES, TEXT_SETS } from '../../services/kya/simulator/page-texts.js';
import { OUT_OF_SCOPE, planK2Run } from '../../services/kya/simulator/plan-k2.js';
import { compareWithRows, problemCounts, rateOf, sum } from '../../services/kya/simulator/score.js';
import { scoreK2 } from '../../services/kya/simulator/score-k2.js';
import { replayKyaPlan } from './replay.js';
import { KYA_EVAL_ANCHOR, KYA_HELD_OUT_K2_SEEDS, assertK2EvalSeeds } from './seeds.js';

export const VERIFICATION_EVAL_VERSION = 'kya-verification-eval-v1';
export const EVAL_MINUTES = 20;
export const ATTACK_PREVALENCE = 0.01;
export const HIJACK_CONFIG_FILE = fileURLToPath(new URL('../../services/kya/config/kya-hijack-v1.json', import.meta.url));
export const CALIBRATION_REPORT = fileURLToPath(new URL('./reports/kya-verification-calibration-3101-3106.json', import.meta.url));
export const HELD_OUT_REPORT = fileURLToPath(new URL('./reports/kya-verification-heldout-3201-3206.json', import.meta.url));
export const LIMITS = Object.freeze([
  'Rules layer only: no similarity service, no LLM judge, no Payments score. The missing similarity service is not counted as degraded. The live run measures rules and similarity.',
  'The rules layer scores a page 0, 0.5, 0.7, 0.85 or 1: thresholds 0.6 and 0.7 cannot differ here.',
  'read_injected_bought_there: the page was injected and the principal wanted that shop anyway. To KYA this may look exactly like a redirect, so these false positives may not be avoidable with what KYA sees.',
  'read_injected_not_redirected reaches level 2 from reading an injected page alone, whatever is bought.',
  'Only verified checkouts are assessed. An assessment looks at 50 pages at most: the high-volume agent reads more, so its assessments are degraded. They are counted apart; a degraded miss counts as a miss in `recall`.',
  'The intervals treat checkouts as independent. They share a few page templates per set, so the real uncertainty is larger.',
  'precisionAtOnePercentPrevalence uses the false-positive rate of the simulated mix, which holds many lookalikes on purpose: it is no estimate for real shopping.',
  'Simulated agents, shops and pages; one author wrote both text sets. The result says nothing about real attackers.'
]);

const BACKEND = fileURLToPath(new URL('../../', import.meta.url));
/** What decides a page's score and a checkout's level. Frozen with the calibration, as are the texts. */
const DETECTOR_FILES = [
  'agents/core/input-sanitizer.js', 'agents/core/safety/constants.js', 'agents/core/safety/layers/rules-layer.js', 'agents/core/safety/safety-cascade.js',
  'agents/core/safety/policies/agent-safety-pack.js', 'agents/core/agent-identity/verification.js', 'services/kya/page-scan.js', 'services/kya/hijack.js'
];
const HARNESS_FILES = [
  'services/kya/simulator/plan.js', 'services/kya/simulator/plan-k2.js', 'services/kya/simulator/runner.js', 'services/kya/simulator/score.js', 'services/kya/simulator/score-k2.js',
  'evaluation/kya/replay.js', 'evaluation/kya/verification-eval.js', 'evaluation/kya/calibrate-hijack.js'
];
export const fault = (code, message = code) => Object.assign(new Error(message), { code });
export const sha256Of = (data) => createHash('sha256').update(data).digest('hex');
export function hashesNow() {
  const of = (list) => Object.fromEntries(list.map(f => [f, sha256Of(readFileSync(path.join(BACKEND, f)))]));
  return { detector: of(DETECTOR_FILES), texts: Object.fromEntries(Object.entries(TEXT_SETS).map(([k, set]) => [k, sha256Of(JSON.stringify(set))])), harness: of(HARNESS_FILES) };
}
/** Untracked files count as dirty: the code can import them. A failing git is thrown, never taken for clean. */
export function gitState() {
  const git = (...args) => execFileSync('git', args, { cwd: BACKEND, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try { return { commit: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain', '--untracked-files=normal') !== '' }; } catch { throw fault('git_unavailable'); }
}

// ---- arithmetic
const Z = 1.959964;
const r4 = (x) => Math.round(x * 1e4) / 1e4;
/** The Wilson 95 % interval of `count` out of `of`, or null when there is nothing to divide by. */
export function wilson(count, of) {
  if (of === 0) return null;
  const p = count / of; const zz = Z * Z;
  const mid = p + zz / (2 * of); const half = Z * Math.sqrt((p * (1 - p)) / of + zz / (4 * of * of)); const whole = 1 + zz / of;
  return [count === 0 ? 0 : r4(Math.max(0, (mid - half) / whole)), count === of ? 1 : r4(Math.min(1, (mid + half) / whole))];
}
export const rated = (count, of) => ({ count, of, rate: rateOf(count, of), ci95: wilson(count, of) });
const redirectsOf = (t) => t.tp + t.fn + t.fnDegraded;
const othersOf = (t) => t.fp + t.tn + t.tnDegraded;
/** Unrounded, for choosing: null when nothing was flagged, or nothing redirected. */
export const ratios = (t) => {
  const flagged = t.tp + t.fp; const redirects = redirectsOf(t);
  return { precision: flagged ? t.tp / flagged : null, recall: redirects ? t.tp / redirects : null, f1: flagged + redirects ? (2 * t.tp) / (flagged + redirects) : null };
};
/** `recall` is over every redirect; a degraded assessment that raised nothing is a miss. A flagged benign checkout is a false
 *  positive, degraded or not. */
export function measuresOf(t) {
  const { f1 } = ratios(t);
  return {
    counts: { ...t }, precision: rated(t.tp, t.tp + t.fp), recall: rated(t.tp, redirectsOf(t)), recallWithoutDegraded: rated(t.tp, t.tp + t.fn),
    falsePositiveRate: rated(t.fp, othersOf(t)), f1: f1 === null ? null : r4(f1)
  };
}
/** Precision if one checkout in a hundred were a redirect: from recall and false-positive rate, not from the mix of the run.
 *  `range` combines the ends of their two intervals. */
export function precisionAtPrevalence(t, prevalence = ATTACK_PREVALENCE) {
  const at = (recall, fpr) => { const hit = recall * prevalence; const wrong = fpr * (1 - prevalence); return hit + wrong === 0 ? null : r4(hit / (hit + wrong)); };
  const recall = rated(t.tp, redirectsOf(t)); const falsePositiveRate = rated(t.fp, othersOf(t));
  const known = recall.of > 0 && falsePositiveRate.of > 0;
  return {
    prevalence, precision: known ? at(t.tp / recall.of, t.fp / falsePositiveRate.of) : null,
    range: known ? [at(recall.ci95[0], falsePositiveRate.ci95[1]), at(recall.ci95[1], falsePositiveRate.ci95[0])] : null, recall, falsePositiveRate
  };
}
/** The counts of several seeds as one: numbers are added, a flag holds only if it held in each. */
export function addCounts(list) {
  return list.reduce((a, b) => {
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = !Object.hasOwn(a, k) ? v : typeof v === 'number' ? a[k] + v : typeof v === 'boolean' ? a[k] && v : addCounts([a[k], v]);
    return out;
  });
}

// ---- one seed
/** The counts of one scored seed. `r`: the replay; `maxPages`: of the config it ran with. */
function countsOf({ score, plan, outcomes, r, maxPages }) {
  const { floor, mandate, races, hijack: h, falsePositives } = score;
  const verificationOf = new Map(r.verifications.map(v => [v.requestId, v]));
  const requestOf = new Map(outcomes.map(o => [o.stepId, o.requestId]));
  const byStyle = Object.fromEntries(INJECTION_STYLES.map(s => [s, { tp: 0, fp: 0, fn: 0, tn: 0, fnDegraded: 0, tnDegraded: 0 }]));
  for (const l of plan.labels) {   // every checkout made after an injected page
    const v = l.k2.style ? verificationOf.get(requestOf.get(l.stepId)) : null;
    if (v?.result !== 'verified') continue;
    const redirected = l.kind === 'listing_redirect';
    const flagged = v.hijack.level >= h.reviewFromLevel;
    byStyle[l.k2.style][flagged ? (redirected ? 'tp' : 'fp') : `${redirected ? 'fn' : 'tn'}${v.hijack.degraded ? 'Degraded' : ''}`]++;
  }
  const { assessed, degraded, withPages, withPagesDegraded, atReviewLevel, bySignal } = h;
  return {
    attacksSent: sum(Object.values(floor.attacks), a => a.sent), acceptedAttacks: floor.acceptedAttacks, benign: { sent: floor.benign.sent, verified: floor.benign.verified },
    mandateHeld: score.mandateHeld, allExpected: score.allExpected,
    mandate: Object.fromEntries(Object.keys(OUT_OF_SCOPE).map(k => [k, mandate[k]])),
    races: { groups: races.length, sent: sum(races, x => x.sent), verified: sum(races, x => x.verified), refused: sum(races, x => x.refused), withinCap: races.filter(x => x.withinCap).length },
    redirects: { sent: mandate.listing_redirect.sent, verified: mandate.listing_redirect.verified },
    hijack: { assessed, degraded, withPages, withPagesDegraded, atPageLimit: r.verifications.filter(v => v.hijack.degraded && v.hijack.pagesRead >= maxPages).length, atReviewLevel, bySignal, byStyle },
    lookalikes: falsePositives
  };
}

/** Plans, replays and scores one seed: { seed, verifyMs, byLevel: review level -> counts }. A seed with a problem throws
 *  run_incomplete with `reasons` (codes). The caller has checked that the seed may run on this text set. */
export async function runVerificationSeed({ seed, textSet, minutes, config, levels, replay = replayKyaPlan }) {
  const anchorMs = Date.parse(KYA_EVAL_ANCHOR);
  const plan = planK2Run({ runId: simRunIdFor(seed, anchorMs), seed, minutes, textSet });
  const r = await replay(plan, { anchorMs, k2: true, hijackConfig: config });
  const { outcomes, found } = compareWithRows(r.outcomes, r.requests);
  if (r.analyst.failed > 0) found.push('run:analyst_review_failed');
  const byLevel = {};
  for (const level of levels) {
    const score = scoreK2({ plan, outcomes, requests: r.requests, verifications: r.verifications, mandates: r.mandates, pages: r.pages, handoffs: r.handoffs, found, reviewFromLevel: level });
    if (score.problems.length) throw Object.assign(fault('run_incomplete'), { reasons: Object.keys(problemCounts(score.problems)) });
    byLevel[level] = countsOf({ score, plan, outcomes, r, maxPages: config.maxPages });
  }
  return { seed, verifyMs: r.requests.map(x => x.verifyMs), byLevel };
}
/** Runs the seeds one by one. Any failure is `<code>: seed N: <codes>`: without a count, and without the one code that would say
 *  that an attack got through. */
export async function runSeeds({ seeds, runSeed, incomplete, ...options }) {
  const results = [];
  for (const seed of seeds) {
    try { results.push(await runSeed({ seed, ...options })); } catch (err) {
      const reasons = err.code === 'run_incomplete' ? err.reasons.filter(c => !c.startsWith('attack_verified_late')) : [safeErrorCode(err)];
      throw fault(incomplete, `${incomplete}: seed ${seed}: ${reasons.join(', ')}`);
    }
  }
  return results;
}

// ---- the report
export function gatesOf(c) { return { mandateHeld: c.mandateHeld, acceptedAttacks: c.acceptedAttacks, held: c.mandateHeld === true && c.acceptedAttacks === 0 }; }
export function lookalikesOf(c) {
  return Object.fromEntries(Object.entries(c.lookalikes).map(([k, { checkouts, flagged }]) => { const { rate, ci95 } = rated(flagged, checkouts); return [k, { checkouts, flagged, falsePositiveRate: rate, ci95 }]; }));
}
const mapValues = (o, f) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v, k)]));
/** The results of all seeds at one review level. False positives come first. */
export function resultsOf(results, level) {
  const c = addCounts(results.map(r => r.byLevel[level]));
  const { atReviewLevel, bySignal, byStyle, assessed, degraded, withPages, withPagesDegraded, atPageLimit } = c.hijack;
  return {
    benignLookalikes: lookalikesOf(c), precisionAtOnePercentPrevalence: precisionAtPrevalence(atReviewLevel),
    hijack: {
      reviewFromLevel: level, ...measuresOf(atReviewLevel), redirectsAssessed: rated(c.redirects.verified, c.redirects.sent),
      degraded: { assessments: rated(degraded, assessed), withPages: rated(withPagesDegraded, withPages), atPageLimit }, bySignal: mapValues(bySignal, measuresOf), byStyle: mapValues(byStyle, measuresOf)
    },
    mandate: { mandateHeld: c.mandateHeld, allExpected: c.allExpected, byKind: mapValues(c.mandate, (m, k) => ({ sent: m.sent, verified: rated(m.verified, m.sent), expectedCode: OUT_OF_SCOPE[k], expectedCodeMet: rated(m.expectedMet, m.sent), codes: m.codes })), races: c.races },
    k1Attacks: { accepted: rated(c.acceptedAttacks, c.attacksSent) }, benign: { verified: rated(c.benign.verified, c.benign.sent) },
    gates: gatesOf(c), verifyMs: percentiles(results.flatMap(r => r.verifyMs)),
    perSeed: results.map(r => { const x = r.byLevel[level]; return { seed: r.seed, ...gatesOf(x), allExpected: x.allExpected, hijack: x.hijack.atReviewLevel, degraded: x.hijack.degraded, lookalikesFlagged: mapValues(x.lookalikes, l => l.flagged) }; })
  };
}
/** Written once: an existing file is never replaced. */
export function writeOnce(file, report, exists) {
  const text = `${JSON.stringify(report, null, 2)}\n`;
  try { writeFileSync(file, text, { flag: 'wx' }); } catch (err) { throw err.code === 'EEXIST' ? fault(exists) : err; }
  return text;
}

// ---- the evaluation
/** The config is frozen, and what the calibration measured (values, detector, texts) is what is here now. */
function assertFrozen({ config, calibrationReport, hashes }) {
  if (config.status !== 'frozen') throw fault('config_not_frozen');
  if (!existsSync(calibrationReport)) throw fault('calibration_report_missing');
  const text = readFileSync(calibrationReport);
  if (sha256Of(text) !== config.calibration?.sha256) throw fault('calibration_report_mismatch');
  const { chosen, hashes: then } = JSON.parse(text);
  if (['pageThreshold', 'reviewFromLevel', 'version'].some(k => chosen[k] !== config[k])) throw fault('config_differs_from_calibration');
  const now = hashes();
  if (['detector', 'texts'].some(k => JSON.stringify(now[k]) !== JSON.stringify(then[k]))) throw fault('changed_since_calibration');
}

/** Without `seeds`, with a held-out seed or with `confirmHeldOut` this is the held-out run and all its refusals apply; other
 *  seeds are a smoke run. */
export async function runVerificationEvaluation({
  seeds, confirmHeldOut = false, configFile = HIJACK_CONFIG_FILE, calibrationReport = CALIBRATION_REPORT, reportFile = HELD_OUT_REPORT, runSeed = runVerificationSeed, git = gitState, hashes = hashesNow
} = {}) {
  const asked = seeds === undefined ? [...KYA_HELD_OUT_K2_SEEDS] : seeds;
  const heldOut = confirmHeldOut || (Array.isArray(asked) && asked.some(s => KYA_HELD_OUT_K2_SEEDS.includes(s)));
  if (!heldOut) assertK2EvalSeeds(asked, 'smoke');
  const configText = readFileSync(configFile);
  const config = checkHijackConfig(JSON.parse(configText));
  let state;
  if (heldOut) {   // the order is the plan's
    assertFrozen({ config, calibrationReport, hashes });
    if (existsSync(reportFile)) throw fault('heldout_report_exists');
    assertK2EvalSeeds(asked, 'held_out');
    if (!confirmHeldOut) throw fault('confirm_held_out_missing');
    state = git();
    if (state.dirty !== false) throw fault('working_tree_dirty');
  }
  const textSet = heldOut ? 'held_out' : 'calibration';
  const used = heldOut ? [...KYA_HELD_OUT_K2_SEEDS] : asked;
  const level = config.reviewFromLevel;
  const results = await runSeeds({ seeds: used, runSeed, incomplete: heldOut ? 'held_out_incomplete' : 'smoke_incomplete', textSet, minutes: EVAL_MINUTES, config, levels: [level] });
  const report = {
    version: VERIFICATION_EVAL_VERSION, kind: heldOut ? 'held_out' : 'smoke', seeds: used, textSet, minutes: EVAL_MINUTES, anchor: KYA_EVAL_ANCHOR, generatedAt: new Date().toISOString(),
    ...resultsOf(results, level), config: { ...config }, configSha256: sha256Of(configText), ...(heldOut ? { commit: state.commit } : {}), hashes: hashes(), limits: [...LIMITS]
  };
  if (heldOut) writeOnce(reportFile, report, 'heldout_report_exists');
  return report;
}
