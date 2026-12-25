// backend/services/kya/liability/evaluation-report.js — the committed held-out report of the liability rules, for the Liability page
// and the rule card (plan K4 Task 6): one fixed file name (a test pins it to the evaluation's own), named fields only. The one thing
// it computes is the sentence that stands beside every suggestion of the account holder: from the counts of the report, so that the
// page, the confirmation and the card say the same, and say something else when the numbers do.
import { lstatSync } from 'fs';
import { REPORTS_DIR, V, fields, list, map, project, readCommitted } from '../benchmark-reports.js';

export const EVALUATION_FILE = 'kya-friendly-fraud-heldout-3401-3406.json';

const RATE = fields('count', 'of', 'rate', 'ci95', 'builtIn', 'note');
const CELL = { ...RATE, nobody: RATE, possibleMaximum: RATE };
const PROPOSED = map({ of: V, principal: RATE, operator: RATE, platform: RATE, nobody: RATE });
const ARM = fields('won', 'rate', 'ci95');
const WINS = map(list({ recognition: V, disputes: V, without: ARM, with: ARM, changed: V }));
const REPORT = {
  kind: V, seeds: V, disputes: V, generatedAt: V, commit: V, attempts: V, disclosures: V, limits: V,
  harmful: {
    principalWronglyProposed: { genuine_victim: CELL, pooled: { end: CELL, intake: CELL }, builtInAtEnd: map(RATE), note: V },
    victimWronglySupported: { ...CELL, byVariant: map(RATE) }
  },
  proposals: { end: PROPOSED, endByVariant: PROPOSED },
  evidence: { friendlyFraudSupported: CELL },
  builtIn: fields('checked', 'differing'),
  winRates: WINS, inputs: fields('rules')
};

const isCount = (c) => Number.isInteger(c?.count) && Number.isInteger(c?.of) && c.of > 0 && c.count >= 0 && c.count <= c.of && Array.isArray(c.ci95) && c.ci95.length === 2 && c.ci95.every(Number.isFinite);
const missing = (url) => { try { lstatSync(url); return false; } catch (err) { return err?.code === 'ENOENT'; } };
const share = ({ count, of }) => `${count} of ${of} (${Math.round((count / of) * 100)} %)`;

function principalText(victims, ordinary, separates) {
  const counts = `In the held-out test with simulated disputes, the rules suggested the account holder for ${share(victims)} real victims and for ${share(ordinary)} people who had made an ordinary purchase and denied it.`;
  return `${counts} ${separates ? 'The suggestion is still not proof that the account holder is not a victim.' : 'So this suggestion does not tell a real victim from somebody who is not telling the truth.'}`;
}

/** The report's table of assumed credit for agent evidence, gain and harm in one row, so that neither is shown without the other. It is an
 *  assumption of the evaluation: read here to be shown, by nothing that scores, drafts or decides (friendly-fraud-episode.test.js). */
const assumedCreditOf = ({ friendly_fraud: gain = [], genuine_victim: harm = [] } = {}) => gain.flatMap(({ recognition, ...friendlyFraud }) => {
  const victims = harm.find(r => r.recognition === recognition);
  if (!victims) return [];
  const { recognition: _same, ...realVictims } = victims;
  return [{ assumedCredit: recognition, friendlyFraud, realVictims }];
});

/** `{ available: true, report, principal: { victims, ordinary, separates, text } }` or `{ available: false, reason }`. */
export function liabilityEvaluation({ dir = REPORTS_DIR } = {}) {
  const url = new URL(EVALUATION_FILE, dir);
  const raw = readCommitted(url);
  if (!raw) return { available: false, reason: missing(url) ? 'held_out_report_missing' : 'held_out_report_unreadable' };
  const { winRates, ...report } = project(raw, REPORT) ?? {};
  const victims = report.harmful?.principalWronglyProposed?.genuine_victim;
  const ordinary = report.proposals?.endByVariant?.['friendly_fraud/plain']?.principal;
  if (report.kind !== 'held_out' || !isCount(victims) || !isCount(ordinary)) return { available: false, reason: 'held_out_report_unreadable' };
  const separates = ordinary.ci95[0] > victims.ci95[1];   // the rules name ordinary deniers clearly more often than victims
  return { available: true, report: { ...report, assumedCredit: assumedCreditOf(winRates) }, principal: { victims, ordinary, separates, text: principalText(victims, ordinary, separates) } };
}
