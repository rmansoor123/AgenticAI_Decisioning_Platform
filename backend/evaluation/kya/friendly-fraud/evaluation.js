// backend/evaluation/kya/friendly-fraud/evaluation.js — the friendly-fraud evaluation (plan K4 Task 5): how often the evidence and the
// proposals are right and wrong when the cause of each dispute is known. Offline and free.
// Calibration (3101-3106) only shows that every cause occurs and every dispute completes; it prints no result, so nothing can be
// tuned on it, and it freezes the config: a seal over the config itself, the phrase files, the versions of the rules and weights, and the
// code that decides. The list of that code cannot be complete, so after calibration nothing under backend/ may change at all (nor package.json
// and its lock) but the config it froze and the attempts log: git says so, and otherwise the calibration has to be made again.
// The held-out seeds (3401-3406) give ONE report: every refusal comes before the first plan, the report is written with 'wx' before a number
// is printed, each attempt is logged without one. An attempt that failed has printed no number, so another may follow (decided
// knowingly); the report names them all. Once a report was written it is spent, also when the file or the log is gone: the history has them.
// Other seeds are a smoke run that writes nothing.
import { randomUUID } from 'crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { canonicalJson } from '../../../agents/core/safety/governance/canonical-json.js';
import { safeErrorCode } from '../../../services/kya/constants.js';
import { CAUSES } from '../../../services/kya/simulator/plan-k4.js';
import { SIMULATOR_FREEZE, assertSimulatorFrozen } from '../simulator-freeze.js';
import { createFarmGit } from '../farm-seal.js';
import { KYA_K4_SEEDS, assertK4Seed } from '../seeds.js';
import { cleanState, sha256Of, writeOnce } from '../verification-eval.js';
import { PHRASE_FILES, readBackendFile, runEpisode, versionsInUse } from './episode.js';
import { assertControl, tablesOf } from './metrics.js';

export const REPORT_VERSION = 'kya-friendly-fraud-v1';
export const CONFIG_FILE = fileURLToPath(new URL('../config/friendly-fraud-eval-v1.json', import.meta.url));
export const REPORT_FILE = fileURLToPath(new URL('../reports/kya-friendly-fraud-heldout-3401-3406.json', import.meta.url));
/** Beside the report, as git names it. */
export const ATTEMPTS_FILE = 'backend/evaluation/kya/reports/kya-friendly-fraud-heldout-attempts.jsonl';
/** As git names them; what may change after the calibration. */
const REPORT_PATH = 'backend/evaluation/kya/reports/kya-friendly-fraud-heldout-3401-3406.json';
const MAY_CHANGE = Object.freeze(['backend/evaluation/kya/config/friendly-fraud-eval-v1.json', ATTEMPTS_FILE]);
const fault = (code, message = code) => Object.assign(new Error(message), { code });

/** The plan's section "How the evaluation avoids measuring its own rule", in full and unchanged; the last entry is ours. */
export const DISCLOSURES = Object.freeze([
  'The simulated issuer decides disputes from the strength of the cited evidence. If K4 added "mandate evidence raises the win probability" to it, the evaluation would report the number typed into the simulator. So:',
  '1. No mandate rule goes into the simulator. `sim-issuer-decision-v1`, its weights and `dispute-evidence-v1.json` stay unchanged. In the live system a mandate therefore wins nothing extra; it helps the analyst and the liability decision.',
  '2. The main result does not use the issuer at all. It compares evidence and proposals with ground truth: how often a friendly-fraud dispute has complete, supporting evidence; how often evidence wrongly supports the platform when the account holder is a real victim; and the full table of true cause × proposed party.',
  '3. The win rate is reported as a sensitivity table, not as a finding. Both arms use the same dispute, the same base evidence and the same random roll; the only difference is whether the agent facts are cited. How much an issuer would credit them is unknown, so it is an explicit assumption `r`, fixed in advance at 0, 0.25, 0.5 and 1. All four rows are always shown; none is the headline. The function lives in `evaluation/` only.',
  '4. `r = 0` is a control: it must give exactly zero difference, otherwise the comparison is broken and nothing is written.',
  '5. The harm is shown next to the gain: for each `r`, additional disputes won against real victims.',
  'What it still cannot show, and the report says so: the difference is never negative by construction; the causes and the evidence come from the same simulator, so good agreement proves that the rules work as designed, not that they are right about real disputes; how often each cause occurs is a choice, so no overall rate is a forecast.',
  'Added after the quotation: point 2 is the plan\'s wording; the two counts it names as part of the main result, supporting evidence for friendly fraud and for real victims, are both fixed by construction and measure nothing.'
]);
export const LIMITS = Object.freeze([
  '`r = 0` is identical by construction: it checks the comparison and is no result.',
  'Agent evidence can never lower the simulated win rate here: evidence that speaks against the purchase changes nothing in either arm.',
  'Numbers with `builtIn: true` are fixed by the plan and the rules together and are no measurements: they have no rate and no interval. `builtIn.differing` compares the verdict of the evidence of every dispute with the one its variant fixes, and, for outside_mandate, key_compromised, invalid_accepted and friendly fraud on a reported key, the party proposed at the end; it counts the disputes where either is another one. It does not look at the proposals at intake, nor at the party proposed for other disputes.',
  'A victim without a trace, a stolen key that nobody has reported and friendly fraud are each an ordinary, verified purchase, and the rules treat them alike. They must therefore get such victims wrong wherever they propose anybody; how many victims there are is a choice of the plan.',
  'The causes are not drawn from the same purchases. Stolen and retired keys never belong to the high-volume agent, nor to an agent whose key the plan rotates or revokes. Purchases of that agent are left for plain friendly fraud, untraced victims and complaints about the goods. It reads more pages than one check looks at, so their share of "nobody" is higher than it would be over all purchases, and that of key_retired, and of stolen keys at intake, lower. The shares of "nobody" cannot be compared between causes.',
  'Friendly fraud on a key that is reported compromised later goes to the operator by rule, whenever the purchase was made: the time of the theft is not stored. That is 6 of 40 in every run; this share is a choice of the simulator. See friendly_fraud/key_reported_before and _after.',
  'No detector may be trained on this data: parts of the plan give causes away. The number of disputes per key is usually nine on a key reported compromised (178 of 218 keys on development seeds), a retired key stands out too with usually nine to eleven, and it varies more on others; the purchases of invalid_accepted come after all the others of a run. The rules look at neither.',
  'A purchase with a stolen key looks like one of the key holder (same shops, amounts and times), and a victim disputes after the same delays as anybody else, unlike in reality.',
  'invalid_accepted is proposed to the platform by a decision about policy (ruling U2), so agreement there shows only that the decision is applied. Refusals of a full reservation list are not played: they need 500 reservations each.',
  'Refused purchases are paid here because the KYA policies are in shadow. With enforcement most of them would not exist.',
  'A purchase refused in a race for the last of a limit ends with nobody offline: the winning reservations carry the same millisecond as the refusal, so what is stored does not say which came first. Live the times differ; ownRows.refusedRaces does not describe that.',
  'An agent that reads more than 50 pages in the window is not checked in full, so nobody is proposed: ownRows.pageLimit. One simulated high-volume agent makes about a fifth of all purchases (0 to 29 % by seed, development seeds) and causes most of these.',
  'The manipulated purchases use the calibration texts of K2, because the held-out texts are spent. The scanner was tuned on them, so it notices more here than it would on texts it has not seen (0 of 24 there).',
  'Pages were scanned by the rules layer alone, without similarity service or judge. Only the manual packet was submitted; no drafter, no analyst who edits.',
  'The evidence is the one submitted at intake. For a key that is reported later it still supports the purchase: see evidence.byVariant.',
  'The intervals treat disputes as independent. Several share an agent, a key, an account or a page text, so the real uncertainty is larger.',
  'Simulated agents, people, shops and cards: nothing here says how often any of this happens, or how a real issuer decides.'
]);

/** The code that decides what a report says; with the frozen simulator files. */
const SEALED_FILES = Object.freeze([
  'agents/core/agent-identity/liability.js', 'agents/core/agent-identity/liability-rules.json', 'agents/core/payment-risk/representment.js', 'services/kya/liability/agent-evidence.js', 'services/kya/liability/service.js',
  'services/kya/hijack.js', 'services/kya/page-scan.js', 'services/payments/disputes/evidence.js', 'services/payments/disputes/dispute-service.js', 'services/payments/simulator/issuer-decision.js',
  ...['plan-k4', 'dispute-event', 'aftermath', 'page-texts'].map(f => `services/kya/simulator/${f}.js`), 'evaluation/kya/replay.js', ...['episode', 'metrics', 'paired-decision', 'evaluation'].map(f => `evaluation/kya/friendly-fraud/${f}.js`)
]);
export function inputsNow() {
  assertSimulatorFrozen();
  return { ...versionsInUse(), files: { ...SIMULATOR_FREEZE, ...Object.fromEntries([...PHRASE_FILES, ...SEALED_FILES].map(f => [f, sha256Of(readBackendFile(f))])) } };
}
/** Over everything in the config, the commit of the calibration included. */
export function sealOf({ seal: _seal, ...values }, inputs) { return sha256Of(canonicalJson({ values, inputs })); }

const readConfig = (file) => JSON.parse(readFileSync(file, 'utf8'));
/** Every attempt there ever was, from the log and its history -> [{ startedAt, commit, outcome }]; `no_end_recorded`: cut off, or still running. A
 *  number is printed only after the outcome `report_written`: then there is no other attempt. */
function earlierAttempts({ git, reportFile }) {
  const file = path.join(path.dirname(reportFile), path.basename(ATTEMPTS_FILE));
  const lines = [...git.linesEver(ATTEMPTS_FILE), ...(existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [])].filter(l => l.trim() !== '');
  const attempts = new Map();
  for (const line of new Set(lines)) {
    let a;
    try { a = JSON.parse(line); } catch { throw fault('attempts_log_invalid'); }
    if (typeof a?.id !== 'string' || typeof a.outcome !== 'string') throw fault('attempts_log_invalid');
    if (a.outcome === 'report_written') throw fault('held_out_spent');
    if (a.outcome !== 'started' || !attempts.has(a.id)) attempts.set(a.id, { startedAt: a.startedAt, commit: a.commit, outcome: a.outcome === 'started' ? 'no_end_recorded' : a.outcome });
  }
  if (git.everHad(REPORT_PATH)) throw fault('held_out_spent');
  return [...attempts.values()].sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
}
/** After the last seed: the same commit, and nothing changed but what the run itself writes. */
function assertUnchanged(git, before, incomplete, own = []) {
  const now = git.state();
  if (now.commit !== before.commit || now.changed.some(f => !own.includes(f))) throw fault(incomplete, `${incomplete}: tree_changed_during_run; nothing written`);
}
/** Every cause as often as planned: a missing one must not look like a table without errors. */
function missingCause(rows) {
  return Object.entries(CAUSES).filter(([cause, { variants }]) => Object.entries(variants).some(([v, n]) => rows.filter(r => r.cause === cause && r.variant === v).length !== n)).map(([cause]) => `cause_missing_${cause}`);
}
/** Any failure names the seed and codes, never a number. */
async function playAll({ seeds, purposeOf, minutes, runSeed, incomplete }) {
  const rows = [];
  for (const seed of seeds) {
    const stop = (reasons) => { throw fault(incomplete, `${incomplete}: seed ${seed}: ${reasons.join(', ')}; nothing written`); };
    let e;
    try { e = await runSeed({ seed, purpose: purposeOf(seed), minutes }); } catch (err) { stop(err.code === 'episode_incomplete' ? err.reasons : [safeErrorCode(err)]); }
    const missing = missingCause(e.rows);
    if (missing.length) stop(missing);
    rows.push(...e.rows);
  }
  return rows;
}

/** Without `seeds`, with a held-out seed or with `confirmHeldOut` this is the held-out run and all its refusals apply, in this order. */
export async function runFriendlyFraudEvaluation({ seeds, confirmHeldOut = false, configFile = CONFIG_FILE, reportFile = REPORT_FILE, runSeed = runEpisode, git = createFarmGit(), inputs = inputsNow } = {}) {
  const heldOutSeeds = [...KYA_K4_SEEDS.held_out];
  const asked = seeds === undefined ? heldOutSeeds : seeds;
  if (!Array.isArray(asked) || !asked.length || new Set(asked).size !== asked.length) throw fault('seeds_invalid');
  const heldOut = confirmHeldOut || asked.some(s => heldOutSeeds.includes(s));
  const purposeOf = (seed) => (heldOut ? 'held_out' : KYA_K4_SEEDS.smoke.includes(seed) ? 'smoke' : 'development');
  const config = readConfig(configFile);
  const used = inputs();
  let state = null;
  let earlier = [];
  if (heldOut) {
    if (config.status !== 'frozen' || !config.calibration?.commit) throw fault('config_not_frozen');
    if (config.seal !== sealOf(config, used)) throw fault('config_hash_changed');
    if (git.changedSince(config.calibration.commit).some(f => !MAY_CHANGE.includes(f))) throw fault('changed_since_calibration');
    if (existsSync(reportFile)) throw fault('heldout_report_exists');
    earlier = earlierAttempts({ git, reportFile });
    if (asked.length !== heldOutSeeds.length || !heldOutSeeds.every(s => asked.includes(s))) throw fault('seeds_not_the_held_out_set');
    if (!confirmHeldOut) throw fault('confirm_held_out_missing');
    state = cleanState(git);
  }
  for (const s of asked) assertK4Seed(s, purposeOf(s));
  const order = heldOut ? heldOutSeeds : asked;
  const incomplete = heldOut ? 'held_out_incomplete' : 'smoke_incomplete';
  const startedAt = new Date().toISOString();
  const id = randomUUID();   // two attempts of the same moment are two
  const run = async () => {
    const rows = await playAll({ seeds: order, purposeOf, minutes: config.minutes, runSeed, incomplete });
    assertControl(rows);
    return {
      version: REPORT_VERSION, kind: heldOut ? 'held_out' : 'smoke', seeds: order, disputes: rows.length, generatedAt: new Date().toISOString(),
      ...tablesOf(rows, { levels: config.recognitionLevels, minimumCell: config.minimumCell }), control: { recognition: 0, identical: true },
      disclosures: [...DISCLOSURES], limits: [...LIMITS], causes: CAUSES, config, inputs: used, ...(heldOut ? { commit: state.commit, attempts: [...earlier, { startedAt, commit: state.commit, outcome: 'this_report' }] } : {})
    };
  };
  if (!heldOut) return run();

  const log = (outcome) => appendFileSync(path.join(path.dirname(reportFile), path.basename(ATTEMPTS_FILE)), `${JSON.stringify({ id, startedAt, at: new Date().toISOString(), commit: state.commit, outcome })}\n`);
  log('started');
  let report;
  try {
    report = await run();
    assertUnchanged(git, state, incomplete, [ATTEMPTS_FILE]);
    writeOnce(reportFile, report, 'heldout_report_exists');
  } catch (err) {
    try { log(safeErrorCode(err)); } catch { /* the reason of the failure matters more */ }
    throw err;
  }
  log('report_written');
  return report;
}

/** Plays the calibration seeds; when all of them are whole, freezes the config. -> what may be said: no result. */
export async function calibrate({ configFile = CONFIG_FILE, runSeed = runEpisode, git = createFarmGit(), inputs = inputsNow } = {}) {
  const config = readConfig(configFile);
  if (config.status !== 'provisional') throw fault('config_already_frozen');
  const state = cleanState(git);
  const seeds = [...KYA_K4_SEEDS.calibration];
  const incomplete = 'calibration_incomplete';
  const rows = await playAll({ seeds, purposeOf: () => 'calibration', minutes: config.minutes, runSeed, incomplete });
  assertControl(rows);
  const values = { ...config, status: 'frozen', calibration: { seeds, at: new Date().toISOString(), commit: state.commit } };
  const next = { ...values, seal: sealOf(values, inputs()) };
  assertUnchanged(git, state, incomplete);   // the commit it names is the code that ran
  writeFileSync(configFile, `${JSON.stringify(next, null, 2)}\n`);
  return { calibration: 'complete', seeds, disputes: rows.length, status: next.status, seal: next.seal };
}
