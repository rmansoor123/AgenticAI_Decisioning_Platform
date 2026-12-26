// backend/evaluation/seller-risk/baseline.js — both onboarding decisions on the same simulated sellers (plan S1 Task 5). Offline and
// free. The report on the development seeds 5101-5106 is written once per version, on a clean commit; other seeds must be under 100
// and are a trial that writes nothing. Held-out seeds and the seed of the live run are refused.
import { existsSync, mkdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cleanState, createGit, fault, sha256Of, writeOnce } from '../kya/verification-eval.js';
import { planSellers } from '../../services/seller-risk/simulator/plan.js';
import { RATES, SANCTIONED_NAMES, SHARES, VARIANTS } from '../../services/seller-risk/simulator/catalog.js';
import { VERSION as HONEST_VERSION } from '../../services/seller-risk/decision.js';
import { sealMachine } from './sealed.js';
import { NOT_RUN, PLANS, openPresentPath, trainedModelExists } from './present.js';
import { honestWithProvider, honestWithoutProvider } from './honest.js';
import { approvalsSideBySide, decisionTable, duplicatesNoted, honestDetails, presentDetails, spreadOf } from './score.js';

export const BASELINE_VERSION = 'seller-baseline-v1';
export const DEVELOPMENT_SEEDS = Object.freeze([5101, 5102, 5103, 5104, 5105, 5106]);
export const COUNT = 200;
export const REPETITIONS = 20;
export const REPORT_FILE = fileURLToPath(new URL(`./reports/${BASELINE_VERSION}-5101-5106.json`, import.meta.url));
const BACKEND = fileURLToPath(new URL('../../', import.meta.url));

export const ABOUT = Object.freeze([
  'The present decision here is NOT the whole live behaviour. Live, a language model plans the checks and makes the decision; here the rule plan and the rule decision of the agent ran, which are its fallback.',
  'Nothing left the machine. Address, internet address, e-mail, business and fraud list results of the present path are what its tools make up when nobody answers.',
  'The sellers are simulated. Shares and error rates are assumptions (`assumptions`), no findings. The numbers say nothing about real sellers and are no statement on live accuracy.',
  'The main present setting is `chosen`: the checks that the rules of the agent pick for each seller. `full` (all checks) and `basic` (the basic ones) are bounds.',
  'The honest settings with the simulated provider were already computed on the seeds 5101-5106 when the simulator was built (S1 Task 4), so there they are no fresh result.',
  'The two decisions are no fair race: with a simulated provider the honest decision has answers that the present one does not have. Without a provider both see the same installation.',
]);
/** What the numbers of this run rest on, in words. */
function aboutRun({ present, riskModel, repetitions }) {
  const tables = Object.values(present).flatMap(by => Object.values(by));
  const changed = tables.reduce((n, t) => n + t.spread.decisionChanges.count, 0);
  const pointsFor = (states) => {
    const of = Object.values(present).map(by => by[states].riskModelPoints);
    return `${Math.min(...of.map(p => p.lowest))} to ${Math.max(...of.map(p => p.highest))}`;
  };
  const points = `${pointsFor('statesNothing')} points of risk for a seller who states nothing and ${pointsFor('statesVerified')} for one who states "verified"`;
  const [low, high] = [riskModel.lowest.toFixed(3), riskModel.highest.toFixed(3)];
  const scores = low === high ? `about ${low}` : `${low} to ${high}`;
  return [
    `${changed === 0 ? 'No decision' : `${changed} decisions`} changed in ${repetitions} repetitions with other random numbers: with API_MODE=free they are used for waiting times and one value that no rule reads. The random answers of the tools belong to API_MODE=simulation and are not measured here.`,
    riskModel.trained
      ? `The risk model has weights from a file; its scores were ${scores} and its result means ${points}.`
      : `The risk model has no trained weights in this repository and fills them from a formula: every seller got a score of ${scores}. It cannot tell sellers apart, but its result adds ${points}; an approval needs less than 30 in all. The lowest value goes to everybody, more is added by its explanation for the statement and for the country NG, which does not depend on the weights. An installation with trained weights would give other scores and could decide differently.`,
  ];
}

export const LIMITS = Object.freeze([
  'Fraud approved and honest sellers approved belong together: a decision that sends everybody to a person approves no fraud.',
  'The rules never choose the plan `basic` for these sellers, because no ID scan is one open point already. It shows what the basic checks alone do.',
  'The intervals treat sellers as independent. Six runs of one simulator share its rates, so the real uncertainty is larger.',
  'Stand-ins: the database is a list in memory that holds the sellers of the run so far; everything else is empty, so the marketplace starts without history. Waiting times are skipped. Scores of the risk model are computed once per distinct input.',
  `Planned by the agent, but not run, because they need a service or another agent; the rules do not read their results: ${NOT_RUN.join(', ')}.`,
  'A result of the risk model without trained weights is listed apart (`untrained_model`), not among the invented results.',
  'The rules add fixed points, and most sellers end close to the limit of 30 for an approval. A few points more or less for everybody, such as the match with itself or the 6 points for a stated verification, therefore move most decisions at once. Differences between the present settings show this, not a skill.',
  'The sanctions list is a small invented one. No seller has a name on it; similar names can match by chance. Without a provider the honest decision takes so short a list for a broken download and counts sanctions as missing. With the real list it would mostly be answered; the decision stays the same, because identity and bank account can be confirmed for nobody.',
  'The earlier seller of a returning_banned pair is set to blocked before the next seller applies. Nothing could be known about it when it applied.',
  '`toPerson` counts decisions, not the work or the quality of the person. What a person would decide is not measured.',
  'With the simulated provider the simulator says whether a seller is a company. Without a provider everybody counts as one, as live, because the form does not ask.',
  '`notApprovedWithoutThem`: the rules asked again without every invented or format-only result, also those that raised the risk.',
  'The honest decision with a provider was drawn once per seed. It has no repetitions, only the interval.',
]);

/** Everything whose change could change a number. */
const FILES = ['agents/specialized/seller-onboarding-agent.js', 'agents/core/base-agent.js', 'agents/core/threshold-manager.js', 'agents/tools/free-apis.js', 'agents/tools/external-apis.js', 'agents/tools/fraud-databases.js',
  'agents/tools/ofac-screening.js', 'services/ml-platform/models/onboarding-risk-model.js', 'services/ml-platform/models/onboarding-feature-extractor.js',
  'services/seller-risk/assess.js', 'services/seller-risk/decision.js', 'services/seller-risk/checks/result.js', 'services/seller-risk/checks/from-tool-result.js',
  'services/seller-risk/simulator/catalog.js', 'services/seller-risk/simulator/plan.js', 'services/seller-risk/simulator/provider.js',
  ...['sealed', 'present', 'honest', 'score', 'baseline'].map(f => `evaluation/seller-risk/${f}.js`)];
export const hashesNow = () => Object.fromEntries(FILES.map(f => [f, sha256Of(readFileSync(path.join(BACKEND, f)))]));

const sameSet = (seeds) => seeds.length === DEVELOPMENT_SEEDS.length && DEVELOPMENT_SEEDS.every(s => seeds.includes(s));
/** 'development': exactly those seeds; 'trial': seeds under 100. */
export function assertSeeds(seeds, purpose) {
  if (!Array.isArray(seeds) || seeds.length === 0 || new Set(seeds).size !== seeds.length || !seeds.every(s => Number.isSafeInteger(s) && s >= 0)) throw fault('seeds_invalid');
  if (purpose === 'development' ? !sameSet(seeds) : seeds.some(s => s >= 100)) throw fault('seed_refused');
}

const SETTINGS = Object.keys(PLANS).flatMap(plan => [false, true].map(statesVerified => ({ plan, statesVerified, name: statesVerified ? 'statesVerified' : 'statesNothing' })));

const scoreRange = (scores) => ({ distinctScores: new Set(scores).size, lowest: Math.min(...scores), highest: Math.max(...scores) });

/** Plans the sellers and lets both paths decide. Returns the results of the report, without its frame. */
export async function runBoth({ seeds, count, repetitions }) {
  const plans = seeds.map(seed => ({ seed, plan: planSellers({ seed, count }) }));
  const truths = plans.flatMap(({ plan }) => plan.sellers.map(s => ({ ...s.truth, country: s.sellerData.country })));
  const machine = sealMachine();
  try {
    const presentPath = await openPresentPath({ machine, sanctionedNames: SANCTIONED_NAMES });
    const present = {};
    let withEvidence;
    let drawsBefore = machine.draws;
    for (const { plan: which, statesVerified, name } of SETTINGS) {
      const runs = [];
      for (let r = 1; r <= repetitions; r++) {
        const bySeed = [];
        for (const { seed, plan } of plans) bySeed.push(await presentPath.run(plan.sellers, { plan: which, statesVerified, randomSeed: `${seed}:${which}:${name}:${r}`, details: r === 1 }));
        if (r === 1 && which === 'chosen' && !statesVerified) withEvidence = bySeed;
        runs.push(r === 1 ? bySeed.flat() : bySeed.flat().map(x => x.action));
      }
      const [first, ...others] = runs;
      const draws = machine.draws - drawsBefore;
      drawsBefore = machine.draws;
      present[which] = { ...present[which], [name]: { ...decisionTable(truths, first), ...presentDetails(first), spread: { ...spreadOf(truths, [first.map(x => x.action), ...others]), randomNumbersDrawn: draws } } };
    }
    const honestOf = (results) => ({ ...decisionTable(truths, results), ...honestDetails(results) });
    const noProvider = [];
    for (const [i, { plan }] of plans.entries()) noProvider.push(...await honestWithoutProvider(plan, withEvidence[i], presentPath.screenPerson));
    const honest = { noProvider: { ...honestOf(noProvider), duplicatesNoted: duplicatesNoted(truths, noProvider) } };
    for (const variant of VARIANTS) honest[`simulatedProvider_${variant}`] = honestOf(plans.flatMap(({ seed, plan }) => honestWithProvider(plan, seed, variant)));
    return { present, honest, network: machine.tried, riskModel: { trained: trainedModelExists(), ...scoreRange([...presentPath.modelScores.values()].map(s => s.score)) } };
  } finally { machine.restore(); }
}

const frame = ({ kind, seeds, count, repetitions, results, commit = null }) => ({
  version: BASELINE_VERSION, about: [...ABOUT, ...aboutRun({ ...results, repetitions })], approvals: approvalsSideBySide(results.present), kind, seeds, sellersPerSeed: count, repetitions, commit, generatedAt: new Date().toISOString(), honestVersion: HONEST_VERSION,
  ...results, assumptions: { shares: SHARES, rates: RATES }, hashes: hashesNow(), limits: [...LIMITS],
});

/** A trial: any seeds under 100; the result is returned and nothing is written. */
export async function runTrial({ seeds, count = 100, repetitions = 2, run = runBoth }) {
  assertSeeds(seeds, 'trial');
  return frame({ kind: 'trial', seeds, count, repetitions, results: await run({ seeds, count, repetitions }) });
}

/** The baseline, once per version. Every refusal comes before the first plan. */
export async function runBaseline({ reportFile = REPORT_FILE, git = createGit(), run = runBoth } = {}) {
  if (existsSync(reportFile)) throw fault('baseline_report_exists');
  const { commit } = cleanState(git);
  const [seeds, count, repetitions] = [[...DEVELOPMENT_SEEDS], COUNT, REPETITIONS];
  assertSeeds(seeds, 'development');
  const report = frame({ kind: 'development', seeds, count, repetitions, commit, results: await run({ seeds, count, repetitions }) });
  const after = git.state();
  if (after.commit !== commit || after.changed.length > 0) throw fault('tree_changed_during_run');
  mkdirSync(path.dirname(reportFile), { recursive: true });
  writeOnce(reportFile, report, 'baseline_report_exists');
  return report;
}
