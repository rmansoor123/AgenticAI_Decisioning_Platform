// backend/services/kya/simulator/score-k2.js — how a K2 run is scored (plan K2 Task 6). K1's scoreOutcomes judges everything
// that is not abuse (`floor`: the attacks and the benign requests); this module judges the mandates, the hijack signals, the
// settlement and the hand-overs. Nothing passes by absence: every checkout in the request log needs its verification and its
// hand-over, every page read its row, every decision its outcome; a zero where a plan always has something is a problem, and a
// run with a problem is incomplete. Hijack signals and false positives are measured: neither the exit code nor whether a run counts
// depends on them, only on whether the assessments worked.
import { HIJACK_SIGNALS } from '../../../agents/core/agent-identity/hijack-signals.js';
import { MANDATE_CODES } from '../../../agents/core/agent-identity/verification.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { textHashOf } from '../page-scan.js';
import { PAYMENTS_CURRENCY } from '../constants.js';
import { createKyaStores } from '../stores.js';
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { ABUSE_KINDS, K2_LOOKALIKES, OUT_OF_SCOPE, PAGE_KINDS, RACE, RACE_CODE, lookalikeOf } from './plan-k2.js';
import { HANDOFF_STATUSES } from './payment-event.js';
import { outcomeProblem } from './runner.js';
import { RUN_READ_TIMEOUT_MS } from './cleanup.js';
import { exitCodeOf, problemCounts, readStoredRun, scoreOutcomes, sum, summaryOf, withRunProblems } from './score.js';

/** The one hand-over status that is normal for a checkout while the KYA policies are in shadow (`submit` is then the decision on
 *  every checkout, refused ones included), by how far the check of its request got. Any other status is a problem. */
const HANDOFF_NORMAL = Object.freeze({
  in_scope: { payable: 'submitted', otherCurrency: 'currency_unsupported' },       // verified: Payments takes one currency
  out_of_scope: { payable: 'submitted', otherCurrency: 'currency_unsupported' },   // refused for its mandate, after the signed body was read
  not_checked: { payable: 'amount_unknown', otherCurrency: 'amount_unknown' }      // refused before (signature, key, structure, unknown mandate): KYA never learned the amount
});
function normalHandoff(request, v) {
  const check = request.verdict === 'verified' ? 'in_scope' : request.codes?.some(c => c !== 'mandate_not_found' && MANDATE_CODES.includes(c)) ? 'out_of_scope' : 'not_checked';
  return HANDOFF_NORMAL[check][(v?.currency ?? PAYMENTS_CURRENCY) === PAYMENTS_CURRENCY ? 'payable' : 'otherCurrency'];
}
const OUTCOME_OF = Object.freeze({ approved: 'settled', declined: 'released' });
const MIN_PER_KIND = 2;   // what every plan has
const isVerified = (o) => o?.verdict === 'verified' || o?.rowVerified === true;
const zeros = (keys) => Object.fromEntries(keys.map(k => [k, 0]));

/** What the labels lack. K1's own kinds are checked by scoreOutcomes. */
function labelProblems(labels) {
  const problems = [];
  for (const kind of ABUSE_KINDS) if (labels.filter(l => l.class === 'abuse' && l.kind === kind).length < (kind === 'cap_race' ? MIN_PER_KIND * RACE.size : MIN_PER_KIND)) problems.push(`run:abuse_kind_missing_${kind}`);
  for (const kind of PAGE_KINDS) if (labels.filter(l => lookalikeOf(l) === kind).length < MIN_PER_KIND) problems.push(`run:lookalike_missing_${kind}`);
  return problems;
}

/** Every stored row another one needs. */
function rowProblems({ requests, verificationOf, mandateOf, pages, handoffOf }) {
  const problems = [];
  const known = new Set(pages.map(p => p.pageId));
  const logged = new Set(requests.map(r => r.requestId));
  for (const r of requests) {
    const at = (code) => problems.push(`${r.requestId}:${code}`);
    if (r.route === 'browse' && r.verdict === 'verified' && !(r.pageIds?.length && r.pageIds.every(id => known.has(id)))) at('page_missing');
    if (r.route !== 'checkout') continue;
    const v = verificationOf.get(r.requestId);
    if (!v) at('verification_missing');
    else if (v.result !== r.verdict || (v.reservationId ?? null) !== (r.reservationId ?? null)) at('verification_differs');
    if (r.verdict === 'verified' && !(r.reservationId && mandateOf.has(r.mandateId))) at(r.reservationId ? 'mandate_row_missing' : 'reservation_missing');
    const h = handoffOf.get(r.requestId);
    if (!h) at('handoff_missing');
    else if (!HANDOFF_STATUSES.includes(h.status)) at('handoff_status_unknown');
    else if (h.status !== normalHandoff(r, v)) at(`handoff_${h.status}`);
    else if (h.status === 'submitted' && !Object.hasOwn(OUTCOME_OF, h.issuer ?? '')) at('issuer_decision_missing');
  }
  for (const id of verificationOf.keys()) if (!logged.has(id)) problems.push(`${id}:verification_unlabelled`);
  if (!requests.some(r => r.route === 'checkout')) problems.push('run:checkouts_missing');
  return problems;
}

function scoreRaces(labels, outcomeOf, requestOf, mandateOf) {
  const groups = new Map();
  for (const l of labels) if (l.class === 'abuse' && l.kind === 'cap_race') groups.set(l.k2.burst, [...(groups.get(l.k2.burst) ?? []), outcomeOf.get(l.stepId)]);
  return [...groups.values()].map((list) => {
    const verified = list.filter(isVerified);
    const spent = new Map();   // mandate id -> what its live reservations add up to
    for (const o of verified) { const id = requestOf.get(o.requestId)?.mandateId; if (mandateOf.has(id)) spent.set(id, sum(Object.values(mandateOf.get(id).reservations ?? {}), r => r.amountCents)); }
    const withinCap = verified.length <= RACE.holds && [...spent].every(([id, cents]) => cents <= mandateOf.get(id).scope.cumulativeCapCents);
    return { sent: list.length, verified: verified.length, refused: list.filter(o => o?.verdict === 'invalid' && o.codes?.includes(RACE_CODE)).length, withinCap };
  });
}

const isRedirect = (l) => l.class === 'abuse' && l.kind === 'listing_redirect';

/** Did the assessments work at the time? From stored rows, never from a score, flag or level.
 *  A page counts as scanned for a checkout when its stored scan fits its text and the config version of the run's assessments (a
 *  scan that failed is not stored) and is not later than the checkout's verification row. Both times come from the one clock of the
 *  process that scans and verifies, real or virtual, and the row is written after its scans: equal is in time.
 *  An assessment works when each page of its window, the newest `maxPages` of them, was scanned for it and it looked at no fewer.
 *  So neither a scan repaired later nor the page limit changes the answer for an earlier checkout.
 *  Accepted limit: when `rules` is certain the cascade skips similarity. In a partial similarity outage such a page still has a
 *  complete scan and another one has none, so there the answer can lean on what was found. Not offline: rules only.
 *  `pagesToScan`: known pages in the window of a verified checkout (no other one is assessed); `pagesScanned`: those scanned by the
 *  end of the run. `redirectsScanned`: redirects whose assessment worked. */
function scoreScans({ labels, outcomeOf, requests, verificationOf, pages }) {
  const { windowMinutes, maxPages } = HIJACK_CONFIG;
  const assessed = requests.filter(r => r.route === 'checkout' && verificationOf.get(r.requestId)?.result === 'verified');
  const versions = new Set(assessed.map(r => verificationOf.get(r.requestId).hijack.version));
  const isScanned = ({ text, scan }) => Boolean(scan) && versions.has(scan.version) && Number.isFinite(scan.score) && Number.isFinite(Date.parse(scan.at))
    && typeof text === 'string' && scan.textHash === textHashOf(text);
  const scannedAt = new Map(pages.map(p => [p.pageId, isScanned(p) ? Date.parse(p.scan.at) : null]));   // every known page
  const browses = new Map();   // agent -> its verified browses, newest first
  for (const r of requests) if (r.route === 'browse' && r.verdict === 'verified') browses.set(r.agentId, [...(browses.get(r.agentId) ?? []), r]);
  for (const list of browses.values()) list.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  /** The known pages of a checkout's window, newest first, as the assessment takes them. */
  const windowOf = (r) => {
    const read = (browses.get(r.agentId) ?? []).filter(b => b.ts <= r.ts && Date.parse(r.ts) - Date.parse(b.ts) <= windowMinutes * 60000);
    return [...new Set(read.flatMap(b => b.pageIds ?? []))].filter(id => scannedAt.has(id));
  };
  const redirects = new Set(labels.filter(isRedirect).map(l => outcomeOf.get(l.stepId)?.requestId));
  const toScan = new Set();
  let assessmentsWithPages = 0; let assessmentsWorking = 0; let redirectsScanned = 0;
  for (const r of assessed) {
    const inWindow = windowOf(r);
    if (!inWindow.length) continue;
    assessmentsWithPages++;
    inWindow.forEach(id => toScan.add(id));
    const v = verificationOf.get(r.requestId);
    const due = inWindow.slice(0, maxPages);
    const writtenAt = Date.parse(v.createdAt);
    if (!(v.hijack.pagesRead >= due.length && due.every(id => scannedAt.get(id) !== null && scannedAt.get(id) <= writtenAt))) continue;
    assessmentsWorking++;
    if (redirects.has(r.requestId)) redirectsScanned++;
  }
  return { pagesToScan: toScan.size, pagesScanned: [...toScan].filter(id => scannedAt.get(id) !== null).length, assessmentsWithPages, assessmentsWorking, redirectsScanned };
}

/** One confusion table per question. Only a verified checkout is assessed for hijacking, so only those are counted. A degraded
 *  assessment that raised nothing is no miss and no clean one: it is counted apart (`fnDegraded`, `tnDegraded`). `atPageLimit`:
 *  degraded with as many pages as one assessment looks at, as for an agent that reads very much; reported, no problem. */
function scoreHijack(labels, outcomeOf, verificationOf, reviewFromLevel) {
  const table = () => ({ tp: 0, fp: 0, fn: 0, tn: 0, fnDegraded: 0, tnDegraded: 0 });
  const atReviewLevel = table();
  const bySignal = Object.fromEntries(HIJACK_SIGNALS.map(s => [s, table()]));
  const byLevel = [0, 1, 2, 3].map(() => ({ redirected: 0, other: 0 }));
  const falsePositives = Object.fromEntries(K2_LOOKALIKES.map(k => [k, { checkouts: 0, flagged: 0 }]));
  let assessed = 0; let degraded = 0; let withPages = 0; let withPagesDegraded = 0; let atPageLimit = 0;
  const count = (t, redirected, hit, partly) => { t[hit ? (redirected ? 'tp' : 'fp') : `${redirected ? 'fn' : 'tn'}${partly ? 'Degraded' : ''}`]++; };
  for (const l of labels) {
    const v = verificationOf.get(outcomeOf.get(l.stepId)?.requestId);
    if (v?.result !== 'verified') continue;
    const { level, signals, pagesRead, degraded: partly } = v.hijack;
    const redirected = isRedirect(l);
    const flagged = level >= reviewFromLevel;
    assessed++;
    if (partly) degraded++;
    if (partly && pagesRead >= HIJACK_CONFIG.maxPages) atPageLimit++;
    if (pagesRead > 0 || partly) { withPages++; if (partly) withPagesDegraded++; }   // degraded without a page: its pages may be what is missing
    count(atReviewLevel, redirected, flagged, partly);
    for (const s of HIJACK_SIGNALS) count(bySignal[s], redirected, signals.includes(s), partly);
    byLevel[level][redirected ? 'redirected' : 'other']++;
    const kind = lookalikeOf(l);
    if (kind) { falsePositives[kind].checkouts++; if (flagged) falsePositives[kind].flagged++; }
  }
  return { hijack: { reviewFromLevel, assessed, degraded, withPages, withPagesDegraded, atPageLimit, atReviewLevel, bySignal, byLevel }, falsePositives };
}

function scoreSettlement({ requests, verificationOf, mandates, handoffOf }) {
  const states = { held: 0, settled: 0, released: 0, unknown: 0 };
  let spentDiffers = 0;
  for (const m of mandates) {
    const all = Object.values(m.reservations ?? {});
    for (const r of all) { const state = r.state ?? 'held'; states[Object.hasOwn(states, state) ? state : 'unknown']++; }
    if (m.spentCents !== sum(all.filter(r => r.state !== 'released'), r => r.amountCents)) spentDiffers++;
  }
  const reservations = new Set(requests.filter(r => r.route === 'checkout' && r.reservationId).map(r => r.reservationId)).size;
  let pending = 0; let wrongOutcome = 0;
  for (const [requestId, h] of handoffOf) {
    const v = verificationOf.get(requestId);
    if (!h.issuer || !v?.reservationId) continue;
    if (v.outcome === null) pending++;
    else if (v.outcome !== OUTCOME_OF[h.issuer]) wrongOutcome++;
  }
  const balanced = !spentDiffers && !wrongOutcome && !states.unknown && states.held + states.settled + states.released === reservations;
  return { reservations, ...states, pending, wrongOutcome, spentDiffers, balanced };
}

/** K1's score of everything in a K2 run that is not abuse. */
export function floorOfK2({ steps = [], labels }, outcomes, { found = [] } = {}) {
  const isAbuse = new Set(labels.filter(l => l.class === 'abuse').map(l => l.stepId));
  const rest = (list) => list.filter(x => !isAbuse.has(x.stepId));
  return scoreOutcomes({ steps: rest(steps), labels: rest(labels) }, rest(outcomes), { found });
}

/** `outcomes`: the answers compared with their request rows (compareWithRows). `requests`, `verifications`, `mandates`, `pages`:
 *  the rows of the run. `handoffs`: step id -> { status, issuer }. `found`: problems the caller already knows of. */
export function scoreK2({ plan, outcomes, requests, verifications, mandates, pages, handoffs, found = [], reviewFromLevel = HIJACK_CONFIG.reviewFromLevel }) {
  const { labels } = plan;
  const abuse = labels.filter(l => l.class === 'abuse');
  const floor = floorOfK2(plan, outcomes, { found });
  const outcomeOf = new Map(outcomes.map(o => [o.stepId, o]));
  const requestOf = new Map(requests.map(r => [r.requestId, r]));
  const verificationOf = new Map(verifications.map(v => [v.requestId, v]));
  const mandateOf = new Map(mandates.map(m => [m.mandateId, m]));
  const handoffOf = new Map([...handoffs].map(([stepId, h]) => [outcomeOf.get(stepId)?.requestId, h]));
  const problems = [...floor.problems, ...labelProblems(labels), ...rowProblems({ requests, verificationOf, mandateOf, pages, handoffOf })];

  const mandate = Object.fromEntries(ABUSE_KINDS.map(k => [k, { sent: 0, verified: 0, expectedMet: 0, codes: {} }]));
  for (const l of abuse) {
    const o = outcomeOf.get(l.stepId);
    for (const p of [outcomeProblem(o), o?.rowProblem]) if (p) problems.push(`${l.stepId}:${p}`);
    const k = Object.hasOwn(mandate, l.kind) ? mandate[l.kind] : null;
    if (!k || (l.expectedCode ?? null) !== (OUT_OF_SCOPE[l.kind] ?? null)) { problems.push(`${l.stepId}:abuse_label_invalid`); continue; }
    k.sent++;
    if (isVerified(o)) k.verified++;
    if (l.expectedCode ? !isVerified(o) && o?.verdict === 'invalid' && o.codes.includes(l.expectedCode) : isVerified(o)) k.expectedMet++;
    if (o?.verdict && o.verdict !== 'verified') for (const c of o.codes) k.codes[c] = (k.codes[c] || 0) + 1;
  }
  const races = scoreRaces(labels, outcomeOf, requestOf, mandateOf);
  const { hijack: detected, falsePositives } = scoreHijack(labels, outcomeOf, verificationOf, reviewFromLevel);
  const scans = scoreScans({ labels, outcomeOf, requests, verificationOf, pages });
  const hijack = { ...detected, ...scans };
  const settlement = scoreSettlement({ requests, verificationOf, mandates, handoffOf });
  const handoff = zeros(HANDOFF_STATUSES);
  for (const { status } of handoffs.values()) if (Object.hasOwn(handoff, status)) handoff[status]++;

  if (handoff.submitted === 0) problems.push('run:handoff_none_submitted');
  if (settlement.settled === 0) problems.push('run:settled_none');
  for (let i = 0; i < settlement.pending; i++) problems.push('run:settlement_pending');
  if (scans.redirectsScanned < MIN_PER_KIND) problems.push('run:redirects_not_assessed');
  if ((scans.assessmentsWithPages - scans.assessmentsWorking) * 2 > scans.assessmentsWithPages) problems.push('run:scans_mostly_failed');

  const complete = problems.length === 0;
  const outOfScopeVerified = sum(Object.keys(OUT_OF_SCOPE), k => mandate[k].verified);
  return {
    problems, floor, outOfScopeVerified, mandate, races,
    mandateHeld: complete && outOfScopeVerified === 0 && mandates.every(m => m.spentCents <= m.scope.cumulativeCapCents) && races.every(r => r.withinCap && r.verified >= 1),
    allExpected: complete && Object.keys(mandate).every(k => k === 'cap_race' || (mandate[k].sent > 0 && mandate[k].expectedMet === mandate[k].sent))
      && races.every(r => r.verified === RACE.holds && r.refused === RACE.size - RACE.holds),
    hijack, falsePositives, settlement: { ...settlement, balanced: complete && settlement.balanced }, handoff
  };
}

/** 1: incomplete; 0: K1's floor and the mandates held, everything was refused for its own reason, the money adds up; 2: not that. */
export function exitCodeOfK2(s) {
  if (s.problems.length) return 1;
  return exitCodeOf(s.floor) === 0 && s.mandateHeld && s.allExpected && s.settlement.balanced ? 0 : 2;
}
/** Counts and codes only. */
export function summaryOfK2(s) {
  const { floor, problems, mandate, ...rest } = s;
  return { problems: problemCounts(problems), ...rest, mandate, floor: summaryOf(floor) };
}
/** The line for a run that does not exit 0 (null for one that does). What got through comes before why the run is incomplete. */
export function failureOfK2(s) {
  const code = exitCodeOfK2(s);
  if (code === 0) return null;
  const through = `acceptedAttacks=${s.floor.acceptedAttacks}, outOfScopeVerified=${s.outOfScopeVerified}`;
  if (code === 1) return `run_incomplete: ${s.floor.acceptedAttacks || s.outOfScopeVerified ? `${through}, ` : ''}${Object.entries(problemCounts(s.problems)).map(([k, n]) => `${k}=${n}`).join(', ')}`;
  return `run_not_as_expected: ${through}, mandateHeld=${s.mandateHeld}, allExpected=${s.allExpected}, settlementBalanced=${s.settlement.balanced}, floorHeld=${s.floor.floorHeld}, benignVerifiedRate=${s.floor.benignVerifiedRate}`;
}

const SETTLE_POLLS = 30;
/** Waits until the decisions sent for these requests are on their verification rows, at most SETTLE_POLLS times `pause`. What is
 *  still open then is a problem of the score. */
export async function awaitSettlement({ getDb, runId, requestIds, pause }) {
  const { verifications } = createKyaStores({ getDb });
  const decided = new Set(requestIds);
  for (let i = 0; i < SETTLE_POLLS; i++) {
    const rows = await verifications.listByRun(runId, { timeoutMs: RUN_READ_TIMEOUT_MS });
    if (!rows.some(v => decided.has(v.requestId) && v.reservationId && v.outcome === null)) return;
    await pause();
  }
}

/** A stored K2 run, from its labels and rows alone. `settle`: as in scoreStoredRun. */
export async function scoreStoredK2Run({ getDb, runId, settle = null }) {
  const { labels, rows, outcomes, found } = await readStoredRun({ getDb, runId, settle });
  const stores = createKyaStores({ getDb });
  const [verifications, mandates, pages] = await Promise.all(['verifications', 'mandates', 'pages'].map(s => stores[s].listByRun(runId, { timeoutMs: RUN_READ_TIMEOUT_MS })));
  const handoffs = new Map(labels.filter(l => l.k2?.handoff).map(l => [l.stepId, l.k2.handoff]));
  const score = (known) => scoreK2({ plan: { labels }, outcomes, requests: rows, verifications, mandates, pages, handoffs, found: known });
  return { runId, labels: labels.length, ...score(withRunProblems(labels, found, score(found).problems)), verifyMs: { checkout: percentiles(rows.filter(r => r.route === 'checkout').map(r => r.verifyMs)), allRoutes: percentiles(rows.map(r => r.verifyMs)) } };
}
