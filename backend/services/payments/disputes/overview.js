// backend/services/payments/disputes/overview.js — the open /overview disputes block (plan P3 ruling 13): counts only (no id,
// no amount); outcomes decided by the simulated issuer are counted apart and disclosed (R6).
import { DISPUTE_STATES, REASON_CATEGORIES, TERMINAL_STATES, deadlineStatus } from '../../../agents/core/payment-risk/disputes.js';
import { LOSS_SOURCES } from './losses.js';

export const DISPUTE_DISCLOSURES = Object.freeze(['simulated_runs', 'issuer_decisions_simulated']);
const DECIDED_BY = Object.freeze(['simulated_issuer', 'deadline_missed', 'analyst_accepted']);
const zeros = (keys) => Object.fromEntries(keys.map(k => [k, 0]));

export function summarizeDisputesOpen({ disputes, losses, nowMs, escalateDays, truncated = false }) {
  const byState = zeros(DISPUTE_STATES);
  const byCategory = zeros(REASON_CATEGORIES);
  const outcomes = zeros(TERMINAL_STATES);
  const decidedBy = zeros(DECIDED_BY);
  const deadline = { near: 0, overdue: 0 };
  let attention = 0;
  let simWon = 0;
  let simLost = 0;
  for (const d of disputes) {
    if (Object.hasOwn(byState, d.state)) byState[d.state]++;
    if (Object.hasOwn(byCategory, d.reasonCategory)) byCategory[d.reasonCategory]++;
    if (Object.hasOwn(outcomes, d.state)) outcomes[d.state]++;
    if (Object.hasOwn(decidedBy, d.outcome?.decidedBy)) decidedBy[d.outcome.decidedBy]++;
    if (d.outcome?.decidedBy === 'simulated_issuer') { if (d.state === 'won') simWon++; else if (d.state === 'lost') simLost++; }
    const dl = deadlineStatus({ state: d.state, nowMs, dueAt: d.dueAt, dayMs: d.dayMs, escalateDays });
    if (dl === 'near') deadline.near++;
    if (dl === 'missed') deadline.overdue++;
    if (d.attention) attention++;
  }
  const bySource = zeros(LOSS_SOURCES);
  for (const l of losses) if (Object.hasOwn(bySource, l.source)) bySource[l.source]++;
  return {
    total: disputes.length, byState, byCategory, deadline, outcomes, decidedBy,
    simulatedWinRate: simWon + simLost > 0 ? Math.round((simWon / (simWon + simLost)) * 1e4) / 1e4 : null,
    attention, losses: { count: losses.length, bySource }, truncated: truncated === true, disclosures: DISPUTE_DISCLOSURES
  };
}
