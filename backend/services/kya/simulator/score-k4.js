// backend/services/kya/simulator/score-k4.js — how a K4 run is scored (plan K4 Task 5). Its K2 part is scored by score-k2.js as in any K2 run,
// without the purchases that only K4 adds: that scorer has no class for them. They are checked here, each refused for its own reason. Then
// the disputes: how often each party was proposed, by cause, first and last. Measured, not judged: which party a rule names changes no
// exit code; the friendly-fraud evaluation judges that. Works before the aftermath only: the key revocations after a run are requests without a label.
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { createKyaStores } from '../stores.js';
import { RUN_READ_TIMEOUT_MS } from './cleanup.js';
import { CAUSES } from './plan-k4.js';
import { outcomeProblem } from './runner.js';
import { floorOfK2, scoreK2 } from './score-k2.js';
import { readStoredRun, withRunProblems } from './score.js';

const isAdded = (l) => l.class === 'policy_refusal';
const addedSteps = (labels) => new Set(labels.filter(isAdded).map(l => l.stepId));
const without = (list, steps) => list.filter(x => !steps.has(x.stepId));

/** A purchase K4 adds must be refused for the reason it was made for. */
function refusalProblems(labels, outcomes) {
  const outcomeOf = new Map(outcomes.map(o => [o.stepId, o]));
  return labels.filter(isAdded).flatMap((l) => {
    const o = outcomeOf.get(l.stepId);
    const problem = outcomeProblem(o) ?? o.rowProblem ?? (o.verdict === 'invalid' && o.codes.includes(l.expectedCode) && !o.rowVerified ? null : 'policy_refusal_unexpected');
    return problem ? [`${l.stepId}:${problem}`] : [];
  });
}
/** What the simulator itself saw, before anything is read back. */
export function floorOfK4({ steps, labels }, outcomes, { found = [] } = {}) {
  const added = addedSteps(labels);
  return floorOfK2({ steps: without(steps, added), labels: without(labels, added) }, without(outcomes, added), { found: [...found, ...refusalProblems(labels, outcomes)] });
}

/** A stored K4 run, before its aftermath. The same answer as scoreStoredK2Run. */
export async function scoreStoredK4Run({ getDb, runId, settle = null }) {
  const { labels, rows, outcomes, found: first } = await readStoredRun({ getDb, runId, settle });
  const stores = createKyaStores({ getDb });
  const [verifications, mandates, pages] = await Promise.all(['verifications', 'mandates', 'pages'].map(s => stores[s].listByRun(runId, { timeoutMs: RUN_READ_TIMEOUT_MS })));
  const added = addedSteps(labels);
  const addedRequests = new Set(labels.filter(isAdded).map(l => l.requestId));
  const own = (list) => list.filter(r => !addedRequests.has(r.requestId));
  const found = [...first, ...refusalProblems(labels, outcomes)];
  const rest = without(labels, added);
  const handoffs = new Map(rest.filter(l => l.k2?.handoff).map(l => [l.stepId, l.k2.handoff]));
  const score = (known) => scoreK2({ plan: { labels: rest }, outcomes: without(outcomes, added), requests: own(rows), verifications: own(verifications), mandates, pages, handoffs, found: known });
  return { runId, labels: labels.length, policyRefusals: added.size, ...score(withRunProblems(labels, found, score(found).problems)), verifyMs: { checkout: percentiles(rows.filter(r => r.route === 'checkout').map(r => r.verifyMs)), allRoutes: percentiles(rows.map(r => r.verifyMs)) } };
}

const PARTIES = Object.freeze(['principal', 'operator', 'platform', 'nobody']);
/** `rows`: [{ cause, intake, end }], each a party or null -> cause -> { intake, end }: party -> count. */
export function partyTable(rows) {
  const count = (list, at) => Object.fromEntries(PARTIES.map(p => [p, list.filter(r => (r[at] ?? 'nobody') === p).length]));
  return Object.fromEntries(Object.keys(CAUSES).map((cause) => { const list = rows.filter(r => r.cause === cause); return [cause, { intake: count(list, 'intake'), end: count(list, 'end') }]; }));
}
