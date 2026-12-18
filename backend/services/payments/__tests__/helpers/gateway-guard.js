// backend/services/payments/__tests__/helpers/gateway-guard.js — the "gateway stopped" precondition of the payments
// integration suites, checked instead of assumed (P3 final review I1). A running gateway consumes the same private topics
// through the production consumer groups and runs its own in-process dispute / loss locks, so a suite run beside it would
// double-process its checkouts and chargebacks (P3: two writers under one ledger posting key -> imbalanced, flagged
// disputes, a half-processed run in shared Postgres). Called first in beforeAll, before anything is produced: it throws
// `gateway must be stopped` when the gateway's open status route answers, or when any production payments consumer group
// still has members (a gateway that stopped less than a Kafka session timeout ago, or one on another port).
import { CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC, INGESTION_GROUP, DISPUTES_GROUP } from '../../constants.js';

/** KafkaJS group ids as kafka-stream-engine.js names them: `${groupId}-${topic with dots as dashes}`. */
const kafkaGroupOf = (groupId, topic) => `${groupId}-${topic.replace(/\./g, '-')}`;
export const GATEWAY_PAYMENTS_GROUPS = Object.freeze([
  kafkaGroupOf(INGESTION_GROUP, CHECKOUT_TOPIC), kafkaGroupOf(INGESTION_GROUP, ISSUER_TOPIC), kafkaGroupOf(DISPUTES_GROUP, DISPUTES_TOPIC)
]);
export const GATEWAY_STATUS_PATH = '/api/payments/risk/status';

const causeCodes = (err) => {
  const c = err?.cause;
  return [err?.code, c?.code, ...(Array.isArray(c?.errors) ? c.errors.map(e => e?.code) : [])].filter(Boolean);
};

/** Throws unless the gateway is provably stopped: its status route refuses the connection (ECONNREFUSED; any HTTP answer
 *  or any other error, a timeout included, fails) and no production payments consumer group has members. */
export async function assertGatewayStopped({ streaming, suite, port = process.env.PORT || 3001, fetchImpl = fetch, timeoutMs = 3000, groups = GATEWAY_PAYMENTS_GROUPS }) {
  const url = `http://127.0.0.1:${port}${GATEWAY_STATUS_PATH}`;
  const fail = (why) => { throw new Error(`${suite}: gateway must be stopped before this suite runs (${why}); stop it and re-run`); };
  let answered = null;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    answered = res.status;
  } catch (err) {
    if (!causeCodes(err).includes('ECONNREFUSED')) fail(`${url} did not refuse the connection: ${causeCodes(err)[0] || err?.name || 'error'}`);
  }
  if (answered !== null) fail(`${url} answered HTTP ${answered}`);
  const admin = streaming?.admin;
  if (!admin || typeof admin.describeGroups !== 'function') fail('no Kafka admin client to check the production consumer groups');
  const { groups: described = [] } = await admin.describeGroups([...groups]);
  const busy = described.filter(g => Array.isArray(g?.members) && g.members.length > 0).map(g => `${g.groupId} (${g.members.length} member(s))`);
  if (busy.length) fail(`production consumer group(s) still have members: ${busy.join(', ')}; a gateway stopped less than a Kafka session timeout ago clears them shortly`);
}
