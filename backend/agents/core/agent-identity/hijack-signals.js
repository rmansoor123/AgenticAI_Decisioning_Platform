// backend/agents/core/agent-identity/hijack-signals.js — all hijack signals and the level they give (plan K5 Task 6): those of K2 as they are,
// and the one that came later. verification.js stays untouched: committed reports hold its hash.
import { HIJACK_SIGNALS as K2_SIGNALS, hijackLevel as k2Level } from './verification.js';

/** The agent had nothing to do with the counterparty that is paid before it read a flagged page of another one that names it. */
export const FIRST_MET = 'first_met_on_flagged_page';
export const HIJACK_SIGNALS = Object.freeze([...K2_SIGNALS, FIRST_MET]);

/** The level of K2, raised by the new signal: 3 with an injected page since the last purchase, else at least 2. */
export function hijackLevel(signals) {
  const level = k2Level(Array.isArray(signals) ? signals.filter(s => s !== FIRST_MET) : signals);
  if (!Array.isArray(signals) || !signals.includes(FIRST_MET)) return level;
  return Math.max(level, signals.includes('page_injection') ? 3 : 2);
}
