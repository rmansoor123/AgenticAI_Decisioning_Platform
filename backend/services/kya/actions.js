// backend/services/kya/actions.js — which KYA policies one verification fires (plan K2 Task 2, rulings 12, 16). The selection is
// pure; what a fired policy does depends on its mode (executor.js). Codes only.
// `mandate_revoked` and `credential_revoked` count as operator failures: a principal could provoke them, but each needs a new
// request signed by the operator's own agent, and the result is only a recommendation.
import { readFileSync } from 'fs';
import { TRUST_RESULTS, classOf } from '../../agents/core/agent-identity/reason-codes.js';
import { HIJACK_SIGNALS } from '../../agents/core/agent-identity/hijack-signals.js';
import { deepFreeze } from '../ato/constants.js';
import { KYA_POLICIES, KYA_POLICY_IDS as P } from './policies/kya-pack.js';

/** Most invalid verifications of one operator read for the count. */
export const OPERATOR_SCAN = 200;
const HOUR_MS = 3600 * 1000;
const fault = (code) => Object.assign(new Error(code), { code });
const isCount = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;

export function checkActionsConfig(c) {
  if (c?.version !== 'kya-actions-v1' || !isCount(c.failures, OPERATOR_SCAN) || !isCount(c.windowHours, 24 * 7)) throw fault('kya_actions_config_invalid');
  return deepFreeze(c);
}
export const KYA_ACTIONS_CONFIG = checkActionsConfig(JSON.parse(readFileSync(new URL('./config/kya-actions-v1.json', import.meta.url), 'utf8')));

const ACTION_OF = Object.fromEntries(KYA_POLICIES.map(p => [p.policyId, p.action]));

/** `config` is KYA_ACTIONS_CONFIG plus `reviewFromLevel` (1-3) of the hijack config, the one owner of that value. */
export function selectKyaActions(verification, { operatorFailures }, config) {
  const { result, codes, checkoutId, operatorId, hijack } = verification;
  if (!TRUST_RESULTS.includes(result)) throw fault('verification_invalid');
  if (!isCount(config.reviewFromLevel, 3)) throw fault('kya_actions_config_invalid');
  if (!Number.isInteger(operatorFailures) || operatorFailures < 0) throw fault('operator_failures_invalid');
  const picked = [];
  const add = (policyId, subjectKind, subjectId, reasonCodes) => picked.push({ policyId, action: ACTION_OF[policyId], subjectKind, subjectId, reasonCodes });
  const codesOf = (cls) => codes.filter(c => classOf(c) === cls);
  if (result === 'invalid') add(P.REFUSE, 'checkout', checkoutId, codesOf('invalid'));
  if (result === 'unverified') add(P.STEPUP, 'checkout', checkoutId, codesOf('unverified'));
  if (hijack && hijack.level >= config.reviewFromLevel) add(P.REVIEW, 'checkout', checkoutId, HIJACK_SIGNALS.filter(s => hijack.signals.includes(s)));
  if (result === 'invalid' && operatorId && operatorFailures >= config.failures) add(P.RESTRICT, 'operator', operatorId, ['operator_failures']);
  return picked;
}

const BASE_ACTIONS = Object.freeze([[P.REFUSE, 'refuse'], [P.REVIEW, 'review'], [P.STEPUP, 'stepup']]);
/** The strongest action that fired, whatever the modes make of it (plan K3 ruling S4); `allow` when none did. */
export const baseActionOf = (picked) => BASE_ACTIONS.find(([policyId]) => picked.some(p => p.policyId === policyId))?.[1] ?? 'allow';

/** The operator's invalid verifications of the same run in the window before this one, this one included (its row is written
 *  after its actions). Reads only for an invalid result that names an operator, and only kya_verifications: a kya_requests row
 *  can be caused by an outsider who replays a principal statement, and a key ref is never resolved to an operator here.
 *  Verifications can be written out of order, so later ones count too. With more than OPERATOR_SCAN failures in the window
 *  the number is too low (`truncated`); it is still above any threshold only because an operator's rows all belong to one run.
 *  A failed read is thrown: the caller retries. */
export async function countOperatorFailures({ stores, verification, config }) {
  const { verificationId, result, operatorId, ts, runId = null } = verification;
  if (result !== 'invalid' || !operatorId) return { operatorFailures: 0, truncated: false };
  const since = new Date(Date.parse(ts) - config.windowHours * HOUR_MS).toISOString();
  const { rows, truncated } = await stores.verifications.listByOperatorSince(operatorId, since, OPERATOR_SCAN, { where: { result: 'invalid' } });
  const earlier = rows.filter(r => r.verificationId !== verificationId && (r.runId ?? null) === runId);
  return { operatorFailures: earlier.length + 1, truncated };
}
