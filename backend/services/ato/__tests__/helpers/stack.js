// backend/services/ato/__tests__/helpers/stack.js
// Shared by the ATO integration suites (F5: one copy). Production stack only; read-only snapshots (never writes).
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** JSON with object keys sorted at every depth: equal data gives byte-identical text whatever the JSONB key order. */
export const stable = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x));

/**
 * The safety state an integration run must never change:
 *  - policies:  { policyId: stable JSON of the full row } (every field, version history included);
 *  - modes:     JSON of [policyId, mode] sorted by policyId;
 *  - manifests: JSON of [agent_id, stable full row] sorted by agent_id (every capability manifest field, mode included);
 *  - controls:  stable JSON of the global safety_controls row (or null).
 */
/** A baseline modes file ("policyId|mode" per line) -> sorted [policyId, mode] pairs; CRLF, surrounding whitespace and
 *  blank lines are ignored (ATO-2 final fix, 14a minor). */
export const parseBaselineModes = (text) => String(text).split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  .map(l => l.split('|').map(x => x.trim())).sort((a, b) => a[0].localeCompare(b[0]));

export async function snapshotSafety(db) {
  const policies = (await db.getAll('safety_policies', 1000, 0)).map(r => r.data).sort((a, b) => a.policyId.localeCompare(b.policyId));
  const manifests = (await db.getAll('capability_manifests', 500, 0)).map(r => [r.agent_id, stable(r.data)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return {
    policies: Object.fromEntries(policies.map(p => [p.policyId, stable(p)])),
    modes: JSON.stringify(policies.map(p => [p.policyId, p.mode])),
    manifests: JSON.stringify(manifests),
    controls: stable((await db.getById('safety_controls', 'control_id', 'global'))?.data ?? null)
  };
}

export async function countTables(db, tables) {
  return Object.fromEntries(await Promise.all(tables.map(async t => [t, await db.count(t)])));
}

/** A new consumer group starts at "latest": wait until it is Stable before producing (scanners-b2b pattern). The
 *  ingestion's consumerReady (ATO-1 F2) turns true once the engine has connected and subscribed the KafkaJS consumer. */
export async function waitForConsumerReady(ingestion, group, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ready = ingestion.status?.().consumerReady ?? true;
    const consumer = ready ? ingestion.group?._kafkaConsumer : null;
    if (consumer) {
      try {
        const g = await consumer.describeGroup();
        if (g?.state === 'Stable' && g.members?.length > 0) { await sleep(2000); return; }
      } catch { /* group still forming */ }
    }
    await sleep(500);
  }
  throw new Error(`Kafka consumer group ${group} did not become Stable within ${ms} ms`);
}

/** Plan ATO-3 ruling 16: the scheduled auto-demoter refreshes metrics.production on policies that have labels (the four
 *  TS-ATO-* rows once recovery labels exist). The snapshot rule compares those rows without that one field. */
export const stripProductionEvidence = (policies) => Object.fromEntries(Object.entries(policies).map(([id, json]) => {
  if (!id.startsWith('TS-ATO-')) return [id, json];
  const p = JSON.parse(json);
  if (p.metrics) delete p.metrics.production;
  return [id, stable(p)];
}));
