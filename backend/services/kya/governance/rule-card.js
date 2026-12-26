// backend/services/kya/governance/rule-card.js — the card of the liability rules (plan K4 Task 6). Version, rules and the detector's
// result come from the definition file, the measured results from the committed held-out report; neither is typed here. Numbers that
// belong to another version of the rules are not shown.
import { LIABILITY_RULES, LIABILITY_RULES_VERSION } from '../../../agents/core/agent-identity/liability.js';
import { liabilityEvaluation } from '../liability/evaluation-report.js';

const { rules, detector } = LIABILITY_RULES;
const cell = ({ count, of, rate, ci95, builtIn, note, nobody }) => ({ count, of, ...(builtIn ? { fixedByTheSimulation: true } : { rate, ci95 }), ...(nobody ? { nobodyNamed: cell(nobody) } : {}), ...(note ? { note } : {}) });

/** The held-out run judged these rules. The version after them differs in one rule only: it names nobody where they named the account holder (U34). */
const MEASURED = 'kya-liability-v3';

function results(evaluation) {
  if (!evaluation.available) return { status: 'not_available', reason: evaluation.reason };
  const { report, principal } = evaluation;
  if (![LIABILITY_RULES_VERSION, MEASURED].includes(report.inputs?.rules)) return { status: 'not_available', reason: `held_out_report_is_for_${report.inputs?.rules ?? 'unknown_rules'}` };
  const more = (r) => r.with.won - r.without.won;
  return {
    status: 'available', report: 'held-out, simulated disputes', measuredWith: report.inputs.rules, disputes: report.disputes, generatedAt: report.generatedAt, commit: report.commit,
    namedTheAccountHolder: { realVictims: cell(principal.victims), ordinaryFriendlyFraud: cell(principal.ordinary) },
    evidenceSupportsThePlatformAgainstRealVictims: cell(report.harmful.victimWronglySupported ?? {}),
    // gain and harm in one row, never the gain alone; every row is an assumption, none a finding
    assumedCredit: report.assumedCredit.map(r => ({ assumedCredit: r.assumedCredit, moreWonAgainstFriendlyFraud: more(r.friendlyFraud), moreWonAgainstRealVictims: more(r.realVictims) }))
  };
}

export function liabilityRuleCard({ dir } = {}) {
  const evaluation = liabilityEvaluation(dir ? { dir } : {});
  const metrics = results(evaluation);
  return {
    kind: 'kya_rules', modelId: LIABILITY_RULES_VERSION, name: 'Suggested loss carrier for disputed agent purchases',
    status: 'SUGGESTS ONLY (a person confirms, reverses or reopens)',
    purpose: 'Suggests who should carry the loss of a disputed purchase that an AI agent made: the agent operator, the platform, or nobody. It never suggests the account holder; only two reviewers together can choose that. No money moves and no person or agent is restricted because of a suggestion.',
    data: 'Stored records of the purchase: signed request, mandate, reservation, key and credential records, and the page check. No learned weights. The held-out disputes are simulated.',
    metrics,
    details: { rules: rules.map((r, i) => ({ order: i + 1, rule: r.rule, names: r.party ?? 'nobody', text: r.text })) },
    limitations: [
      ...(metrics.status === 'available'
        ? [evaluation.principal.text, 'Because of that result the rules do not suggest the account holder any more. The counts are those of the version before.']
        : ['The rules do not suggest the account holder: they cannot tell a real victim from somebody who denies their own purchase. The counts of the reserved test are not available here.']),
      `The rules cannot tell a manipulated agent from one that was not: the check for manipulation (${detector.version}) found ${detector.found} of ${detector.of} manipulated purchases in its reserved test.`,
      'Nobody is named when records are missing, late or contradict each other. That is a result, not a failure, and it is no finding in favour of anybody.',
      'Evidence that supports the purchase says that the signatures and the mandate fit. It says nothing about manipulation.',
      "That a key was compromised is the operator's own report, and the time of a theft is not stored.",
      'That the platform carries some kinds of refusal is a policy choice, not a finding about the cause.',
      'When two purchases raced for the last of a total limit and the records cannot show the order, the question stays open and nobody is named.',
      'Whether the charged account was the one of the mandate is compared, but who sat at the device is not known.',
      "A lost dispute lowers the operator's reputation in KYA whoever caused it; this suggestion does not change that.",
      'Two reviewer ids can belong to one person; the two-person rule cannot see that.',
      'Simulated disputes only: nothing here says how often any of this happens in reality.'
    ]
  };
}
