// backend/services/payments/disputes/loss-summary.js — the unified loss view (spec §7 "one loss view with attribution by
// pattern and source"; plan P3 R6, ruling 8). Sums in integer cents; attribution by observable fields only; outcomes decided
// by the SIMULATED issuer are split from deterministic ones (deadline missed, analyst, ATO recovery) and disclosed.
import { usdOf } from '../../../agents/core/payment-risk/actions.js';
import { LOSS_SOURCES, LOSS_BASES } from './losses.js';

export const LOSS_DISCLOSURES = Object.freeze(['simulated_runs', 'issuer_decisions_simulated', 'ato_funds_lost_mirrored_read_only', 'attribution_observable_only']);
const TOP_FACTORS = 8;

function group(losses, keyOf, seed = []) {
  const acc = Object.fromEntries(seed.map(k => [k, 0]));
  const n = Object.fromEntries(seed.map(k => [k, 0]));
  for (const l of losses) { const k = keyOf(l) ?? 'none'; acc[k] = (acc[k] || 0) + l.amountCents; n[k] = (n[k] || 0) + 1; }
  return Object.fromEntries(Object.keys(acc).map(k => [k, { count: n[k], usd: usdOf(acc[k]) }]));
}

export function summarizeLosses({ losses, disputes = [], truncated = false }) {
  // Fix round 1 (I2): a loss is a posted payments row or an ATO mirror row (posting null: ATO never posted one); refused,
  // pending and imbalanced rows (and a payments row without a posting) are reported apart as counts, never as amounts.
  const realised = (l) => l.posting?.status === 'posted' || (l.source === 'ato_funds_lost' && l.posting == null);
  const rows = losses.filter(l => Number.isInteger(l?.amountCents) && l.amountCents > 0);
  const valid = rows.filter(realised);
  const unposted = { count: 0, pending: 0, refused: 0, imbalanced: 0, other: 0 };
  for (const l of rows.filter(r => !realised(r))) {
    unposted.count++;
    const st = l.posting?.status;
    unposted[['pending', 'refused', 'imbalanced'].includes(st) ? st : 'other']++;
  }
  const total = valid.reduce((s, l) => s + l.amountCents, 0);
  const simulated = valid.filter(l => l.basis === 'simulated_issuer').reduce((s, l) => s + l.amountCents, 0);
  const factors = Object.entries(group(valid, l => l.attribution?.topFactor)).sort((a, b) => b[1].usd - a[1].usd || a[0].localeCompare(b[0])).slice(0, TOP_FACTORS);
  // Final review M3: a recovery is a won dispute whose reversal is posted; a won dispute whose reversal is pending, refused
  // or imbalanced recovered nothing yet and is reported apart as a count (unposted.recoveries), never as an amount.
  const wonAll = disputes.filter(d => d?.state === 'won' && Number.isInteger(d.amountCents));
  const won = wonAll.filter(d => d.postings?.won?.status === 'posted');
  unposted.recoveries = wonAll.length - won.length;
  return {
    count: valid.length, totalUsd: usdOf(total),
    bySource: group(valid, l => l.source, LOSS_SOURCES), byBasis: group(valid, l => l.basis, LOSS_BASES),
    byReasonCategory: group(valid, l => l.attribution?.reasonCategory), byBand: group(valid, l => l.attribution?.band),
    byTopFactor: Object.fromEntries(factors), byCarrier: group(valid, l => l.attribution?.carrier),
    split: { simulatedDecisionUsd: usdOf(simulated), deterministicUsd: usdOf(total - simulated) },
    recovered: { count: won.length, usd: usdOf(won.reduce((s, d) => s + (d.postings.won.amountCents ?? d.amountCents), 0)), basis: 'simulated_issuer' },
    unposted, truncated: truncated === true, disclosures: LOSS_DISCLOSURES
  };
}
