// backend/services/kya/simulator/live-k4.js — the days after a live K4 run (plan K4 Task 5): the disputes go to Kafka, a person's part is played
// through Payments' own API (approve and submit the manual packet, reassemble when the agent facts changed), operators revoke keys, and KYA's sweep
// proposes who should pay. It ends only when every dispute is decided and KYA has looked again after that: a dispute left open would
// be changed later by the deadline sweep of Payments. A gateway that restarts in between makes no new cases for this run (ruling
// U30): that is named, so that it does not look like too few proposals.
import { disputeEventFor, PAYMENTS_DISPUTES_TOPIC } from './dispute-event.js';
import { KEY_EVENT_DAYS } from './plan-k4.js';
import { problemCounts } from './score.js';
import { partyTable } from './score-k4.js';

export const DISPUTE_DAY_MS = Object.freeze({ min: 5000, max: 60000, default: 10000 });
const TIMEOUT_MS = 10000;
const POLL_MS = 3000;
/** KYA sweeps every minute, Payments every 15 seconds. */
const WAIT_MS = 300000;
const PAGE = 200;
const WINDOW_HOURS = 24;
const MAX_STEPS = 8;
const TERMINAL = Object.freeze(['won', 'lost', 'accepted']);
const STALE = Object.freeze(['agent_evidence_changed', 'agent_evidence_missing']);
const fault = (code) => Object.assign(new Error(code), { code });

/** Payments' dispute API and KYA's status over HTTP. Tokens go to the origin only and are never printed. An unusable answer is null. */
export function createDisputeDesk({ origin, adminToken, reviewerTokens, fetchImpl }) {
  const call = async (path, { method = 'GET', reviewer = null, body } = {}) => {
    try {
      const res = await fetchImpl(`${origin}/api/${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'content-type': 'application/json', 'x-safety-admin-token': adminToken, ...(reviewer ? { 'x-safety-reviewer-token': reviewer } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const json = await res.json();
      return { status: res.status, data: json?.data ?? null, error: json?.error ?? null };
    } catch { return null; }   // the message may name a header value
  };
  const DISPUTES = 'payments/risk/disputes';
  return {
    async isOn() { return (await call(`${DISPUTES}?limit=1`))?.status === 200; },
    /** KYA's liability part: { enabled, sweeps }. */
    async liability() { return (await call('kya/status'))?.data?.liability ?? null; },
    /** The disputes of the run by id, or null when a page could not be read. */
    async list(runId) {
      const found = new Map();
      for (let offset = 0; ; offset += PAGE) {
        const page = (await call(`${DISPUTES}?hours=${WINDOW_HOURS}&limit=${PAGE}&offset=${offset}`))?.data?.disputes;
        if (!Array.isArray(page)) return null;
        for (const d of page) if (d.runId === runId) found.set(d.disputeId, d);
        if (page.length < PAGE) return found;
      }
    },
    /** What an analyst does with one dispute, until it is submitted -> whether it is. A draft is declined: the manual packet is sent. */
    async answer(disputeId) {
      let stale = false;
      for (let i = 0; i < MAX_STEPS; i++) {
        const d = (await call(`${DISPUTES}/${disputeId}`))?.data;
        if (!d) return false;
        if (d.state === 'submitted' || TERMINAL.includes(d.state)) return true;
        if (d.state !== 'evidence_due' || !d.evidence) return false;
        const { version, source, approvedBy } = d.evidence.packet;
        const action = stale || d.evidence.adverseSeen?.length ? 'evidence/reassemble' : source === 'draft' ? 'packet/decline' : approvedBy ? 'submit' : 'packet/approve';
        const r = await call(`${DISPUTES}/${disputeId}/${action}`, { method: 'POST', reviewer: reviewerTokens[action === 'submit' ? 1 : 0], body: { packetVersion: version } });
        if (!r || r.status >= 500) return false;   // asked again in the next round
        stale = r.status === 409 && STALE.includes(r.error);
      }
      return false;
    }
  };
}

/** `disputes`: of resolveDisputes, with the checkout of each; `truth`: disputeRef -> { cause }; `cases()`: KYA's stored cases of the run;
 *  `sweepsBefore`: KYA's sweep count before the first request of the run.
 *  -> { filed, decided, cases, byCause, problems }: counts and codes only. */
export async function playAftermath({ plan, disputes, truth, desk, cases, produce, revoke, now, sleep, dayMs, sweepsBefore }) {
  const startMs = now();
  const dayAt = (day) => startMs + day * dayMs;
  const until = async (ms) => { for (let w = ms - now(); w > 0; w = ms - now()) await sleep(Math.min(w, POLL_MS)); };
  const planned = new Map(disputes.map(d => [d.checkoutId, d]));
  const intake = new Map(); const answered = new Set();
  let sweeps = sweepsBefore;
  /** The count of KYA's sweeps. It only grows, unless the process began anew. */
  async function look() {
    const l = await desk.liability();
    if (!l) return sweeps;
    if (l.enabled !== true) throw fault('liability_off');
    if (l.sweeps < sweeps) throw fault('gateway_restarted');
    sweeps = l.sweeps;
    return sweeps;
  }
  /** One round: answers what can be answered and notes the first proposal of each new case. */
  async function round() {
    await look();
    const list = await desk.list(plan.runId);
    for (const d of list?.values() ?? []) if (d.state === 'evidence_due' && !answered.has(d.disputeId) && await desk.answer(d.disputeId)) answered.add(d.disputeId);
    for (const c of await cases()) if (!intake.has(c.checkoutId)) intake.set(c.checkoutId, c.proposal.party);
    return list;
  }
  /** Rounds until `done(list)`, at most `ms`; what is still missing then is a problem of the report. */
  async function waitFor(done, ms) {
    const end = now() + ms;
    for (;;) {
      const list = await round();
      if (list && done(list)) return;
      if (now() >= end) return;
      await sleep(POLL_MS);
    }
  }
  for (let day = KEY_EVENT_DAYS.before; day < KEY_EVENT_DAYS.after; day++) {
    await until(dayAt(day));
    for (const e of plan.keyEvents.filter(x => x.day === day)) await revoke(e);
    for (const d of disputes.filter(x => x.delayDays === day)) await produce(PAYMENTS_DISPUTES_TOPIC, d.checkoutId, disputeEventFor({ runId: plan.runId, dispute: d, openedMs: now(), dayMs }));
    await round();
  }
  // Every case has its first proposal, and every packet is on its way, before the last keys are reported.
  await waitFor((list) => intake.size === planned.size && [...list.values()].every(d => d.state === 'submitted' || TERMINAL.includes(d.state)), WAIT_MS);
  await until(dayAt(KEY_EVENT_DAYS.after));
  for (const e of plan.keyEvents.filter(x => x.day === KEY_EVENT_DAYS.after)) await revoke(e);
  await waitFor((list) => list.size === planned.size && [...list.values()].every(d => TERMINAL.includes(d.state)), WAIT_MS + 10 * dayMs);
  const seen = await look();
  await waitFor(() => sweeps >= seen + 2, WAIT_MS);   // the first of the two may have begun before the last decision

  const problems = [];
  if (sweeps < seen + 2) problems.push('run:liability_sweep_missing');
  const byCheckout = new Map([...(await desk.list(plan.runId) ?? [])].map(([, d]) => [d.checkoutId, d]));
  const caseOf = new Map((await cases()).map(c => [c.checkoutId, c]));
  const rows = []; let decided = 0;
  for (const [checkoutId, d] of planned) {
    const at = (code) => problems.push(`${d.disputeRef}:${code}`);
    const row = byCheckout.get(checkoutId);
    if (!row) { at('dispute_missing'); continue; }
    if (row.refused) at('dispute_refused');
    else if (!TERMINAL.includes(row.state)) at('dispute_unfinished');
    else if (row.outcome?.decidedBy !== 'simulated_issuer') at('dispute_not_answered');
    else decided++;
    if (row.attention) at('dispute_needs_attention');
    if (!caseOf.has(checkoutId) || !intake.has(checkoutId)) { at('case_missing'); continue; }
    rows.push({ cause: truth[d.disputeRef].cause, intake: intake.get(checkoutId), end: caseOf.get(checkoutId).proposal.party });
  }
  return { filed: disputes.length, decided, cases: rows.length, byCause: partyTable(rows), problems: problemCounts(problems) };
}
