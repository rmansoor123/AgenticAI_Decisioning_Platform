// backend/evaluation/payments/prevention-metrics.js — the prevention metric definitions (plan P2 ruling 17), pure. Money is
// summed in integer cents and reported in USD with 2 decimals; rates with 4. "blocked" = a fraud checkout stopped by the
// platform that the issuer approved (money that would otherwise have moved).
// A4: platform friction excludes what the issuer did on its own: a false decline needs an issuer-approved benign checkout,
// and a challenge failure counts only a platform-required challenge the simulator answered on an issuer-approved one.
import { PAYMENTS_POLICY_IDS as P } from '../../services/payments/policies/payments-pack.js';
import { PATTERNS } from '../../services/payments/simulator/plan.js';
import { FAILED_THREE_DS } from '../../agents/core/payment-risk/vocabulary.js';

const r4 = (x) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
const per1000 = (a, b) => (b ? r4((a / b) * 1000) : null);
const share = (a, b) => (b ? r4(a / b) : null);
const usd = (rows) => Math.round(rows.reduce((s, r) => s + Math.round(r.amount * 100), 0)) / 100;
const FAILED = new Set(FAILED_THREE_DS);
const fired = (r, policyId) => r.fired.some(f => f.policyId === policyId);
const STOP_POLICIES = [P.DECLINE, P.VELOCITY_HOLD];

function carriers(rows) {
  const out = { usd: { issuer: 0, merchant: 0 }, count: { issuer: 0, merchant: 0 } };
  for (const k of ['issuer', 'merchant']) { const xs = rows.filter(r => r.authorized && r.carrier === k); out.usd[k] = usd(xs); out.count[k] = xs.length; }
  return out;
}

export function preventionMetrics(rows) {
  const benign = rows.filter(r => r.pattern === null);
  const fraud = rows.filter(r => r.pattern !== null);
  const blocked = fraud.filter(r => r.stopped && r.issuerApproved);
  const falseDeclines = benign.filter(r => r.stopped && r.issuerApproved && r.stoppedBy !== P.THREE_DS);
  const challengeFailures = benign.filter(r => r.issuerApproved && r.challengeSimulated && FAILED.has(r.challenge));
  const reviews = rows.filter(r => r.review);
  const fc = carriers(fraud);
  const wouldStop = (r) => STOP_POLICIES.some(p => fired(r, p));
  const byPolicy = Object.fromEntries(Object.values(P).map(id => [id, {
    firedBenign: benign.filter(r => fired(r, id)).length, firedFraud: fraud.filter(r => fired(r, id)).length,
    fraudBlockedCount: blocked.filter(r => r.stoppedBy === id).length, fraudBlockedUsd: usd(blocked.filter(r => r.stoppedBy === id)),
    falseDeclines: falseDeclines.filter(r => r.stoppedBy === id).length, falseDeclineUsd: usd(falseDeclines.filter(r => r.stoppedBy === id)),
    wouldHaveFraudUsd: usd(fraud.filter(r => fired(r, id) && r.issuerApproved))
  }]));
  const byPattern = Object.fromEntries(PATTERNS.map(p => {
    const xs = fraud.filter(r => r.pattern === p);
    const b = xs.filter(r => r.stopped && r.issuerApproved);
    const c = carriers(xs);
    return [p, { n: xs.length, usd: usd(xs), blockedCount: b.length, blockedUsd: usd(b), reviewUsd: usd(xs.filter(r => r.review && r.issuerApproved)), authorizedUsdByCarrier: c.usd, wouldHaveStopUsd: usd(xs.filter(r => wouldStop(r) && r.issuerApproved)), firedByPolicy: Object.fromEntries(Object.values(P).map(id => [id, xs.filter(r => fired(r, id)).length])) }];
  }));
  return {
    checkouts: rows.length,
    benign: {
      n: benign.length, challenges: benign.filter(r => r.challengeRequired).length, challengesPer1000: per1000(benign.filter(r => r.challengeRequired).length, benign.length),
      netNewChallenges: benign.filter(r => r.netNewChallenge).length, netNewPer1000: per1000(benign.filter(r => r.netNewChallenge).length, benign.length),
      challengeFailures: challengeFailures.length, challengeFailureUsd: usd(challengeFailures),
      falseDeclines: falseDeclines.length, falseDeclinesPer1000: per1000(falseDeclines.length, benign.length), falseDeclineUsd: usd(falseDeclines),
      reviews: benign.filter(r => r.review).length, reviewsPer1000: per1000(benign.filter(r => r.review).length, benign.length),
      wouldHaveStops: benign.filter(wouldStop).length, wouldHaveStopUsd: usd(benign.filter(wouldStop))
    },
    fraud: {
      n: fraud.length, usd: usd(fraud), blockedCount: blocked.length, blockedUsd: usd(blocked),
      reviewUsd: usd(fraud.filter(r => r.review && r.issuerApproved)), authorizedUsdByCarrier: fc.usd, authorizedCountByCarrier: fc.count,
      wouldHaveStopUsd: usd(fraud.filter(r => wouldStop(r) && r.issuerApproved))
    },
    reviewLoad: { total: reviews.length, per1000Checkouts: per1000(reviews.length, rows.length), benignShare: share(reviews.filter(r => r.pattern === null).length, reviews.length) },
    byPolicy, byPattern
  };
}
