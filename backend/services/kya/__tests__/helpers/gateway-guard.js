// backend/services/kya/__tests__/helpers/gateway-guard.js — the "gateway stopped" precondition of the KYA integration suite,
// checked instead of assumed (the P3 final-review lesson): a running gateway serves the same ingress, consumes kya.* through
// the production group and holds its own per-mandate locks. KYA's own copy (tests import no Payments helper, plan K1 ruling 2).
// assertKyaPortClosed() needs no client, so a suite can ask it before it opens any connection; assertKyaGatewayStopped() asks
// it again and adds the production consumer groups, which also show a gateway on another port (while its monitor runs) and one
// that stopped less than a Kafka session timeout ago.
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, PAYMENTS_ISSUER_TOPIC, MONITOR_GROUP } from '../../constants.js';

/** KafkaJS group ids as kafka-stream-engine.js names them. */
export const kafkaGroupOf = (groupId, topic) => `${groupId}-${topic.replace(/\./g, '-')}`;
export const GATEWAY_KYA_GROUPS = Object.freeze([KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, PAYMENTS_ISSUER_TOPIC].map(topic => kafkaGroupOf(MONITOR_GROUP, topic)));
export const GATEWAY_STATUS_PATH = '/api/kya/status';

const causeCodes = (err) => [err?.code, err?.cause?.code, ...(Array.isArray(err?.cause?.errors) ? err.cause.errors.map(e => e?.code) : [])].filter(Boolean);
const failure = (suite, why) => new Error(`${suite}: gateway must be stopped before this suite runs (${why}); stop it and re-run`);

/** Only a refused connection shows that nothing listens: any HTTP answer and any other error (a timeout too) throws. */
export async function assertKyaPortClosed({ suite, port = process.env.PORT || 3001, fetchImpl = fetch, timeoutMs = 3000 }) {
  const url = `http://127.0.0.1:${port}${GATEWAY_STATUS_PATH}`;
  let answered;
  try { answered = (await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })).status; } catch (err) {
    const codes = causeCodes(err);
    if (codes.includes('ECONNREFUSED')) return;
    throw failure(suite, `${url} did not refuse the connection: ${codes[0] || err?.name || 'error'}`);
  }
  throw failure(suite, `${url} answered HTTP ${answered}`);
}

export async function assertKyaGatewayStopped({ streaming, suite, ...probe }) {
  await assertKyaPortClosed({ suite, ...probe });
  const admin = streaming?.admin;
  if (!admin || typeof admin.describeGroups !== 'function') throw failure(suite, 'no Kafka admin client to check the production consumer groups');
  const { groups = [] } = await admin.describeGroups([...GATEWAY_KYA_GROUPS]);
  const busy = groups.filter(g => Array.isArray(g?.members) && g.members.length > 0).map(g => `${g.groupId} (${g.members.length} member(s))`);
  if (busy.length) throw failure(suite, `production consumer group(s) still have members: ${busy.join(', ')}`);
}
