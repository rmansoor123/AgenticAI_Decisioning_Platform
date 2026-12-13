// backend/services/ato/simulator/runner.js — writes a planned run: IP reputation, identities, ground truth, then Kafka.
import { rowData } from '../../../agents/core/account-security/fields.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { IdentityStore } from '../identity-store.js';
import { AUTH_TOPIC, SELLER_ID_RE } from '../constants.js';
import { GroundTruthStore } from './ground-truth-store.js';
import { createRng } from './rng.js';

const PAGE = 1000;

/** Every row of a table through getAll pages (created_at DESC). Stops on a short page, or when a page adds no new key
 *  (a db double that ignores limit/offset), so it always terminates. */
async function allRows(db, table, keyOf) {
  const out = new Map();
  for (let offset = 0; ; offset += PAGE) {
    const page = (await db.getAll(table, PAGE, offset)).map(rowData).filter(Boolean);
    const before = out.size;
    for (const r of page) { const k = keyOf(r); if (k != null && !out.has(k)) out.set(k, r); }
    if (page.length < PAGE || out.size === before) return [...out.values()];
  }
}

/** Sellers with no seller_identities row (plan-writer ruling 4: a seller belongs to at most one uncleaned run), chosen
 *  by seed among the sellers sorted by id (code-point order, locale independent). */
export async function selectSellers({ getDb, count, seed }) {
  const db = getDb();
  const sellers = (await allRows(db, 'sellers', (s) => s.sellerId)).filter(s => SELLER_ID_RE.test(String(s.sellerId)));
  const taken = new Set((await allRows(db, 'seller_identities', (i) => i.sellerId)).map(i => i.sellerId));
  const free = sellers.filter(s => !taken.has(s.sellerId))
    .sort((a, b) => (a.sellerId < b.sellerId ? -1 : a.sellerId > b.sellerId ? 1 : 0))
    .map(s => ({ sellerId: s.sellerId, country: s.country || null }));
  if (free.length < count) {
    throw Object.assign(new Error(`only ${free.length} seller(s) are free of an uncleaned simulator run; clean one up (--cleanup <runId>) or ask for fewer`), { code: 'not_enough_sellers' });
  }
  return createRng(`select:${seed}`).shuffle(free).slice(0, count);
}

/** Ruling 4, checked before anything is written: a provisioning run needs every seller free; a scheduler tick
 *  (provision=false) needs every seller's identity to belong to this run already. */
async function assertSellers(plan, identities, provision) {
  const found = await Promise.all(plan.identities.map(i => identities.get(i.sellerId)));
  if (provision) {
    const others = [...new Set(found.filter(Boolean).map(i => i.runId || 'unknown'))].sort();
    if (others.length) {
      throw Object.assign(new Error(`${found.filter(Boolean).length} seller(s) of this plan are already in an uncleaned simulator run (${others.join(', ')}); a seller can be in at most one: npm run ato:simulate -- --cleanup <runId> first`), { code: 'seller_in_uncleaned_run' });
    }
  } else if (found.some(i => !i || i.runId !== plan.runId)) {
    throw Object.assign(new Error(`every seller of a provision=false plan must already belong to ${plan.runId}`), { code: 'identity_not_in_run' });
  }
}

/** Writes IP reputation (merging runIds of shared addresses), identities (provision) and ground-truth labels, then
 *  produces every event to auth.events with key sellerId, in plan order (ts order: ingestion relies on it). */
export async function writeRun({ plan, getDb, produce, provision = true }) {
  const identities = new IdentityStore({ getDb });
  await assertSellers(plan, identities, provision);
  const ipRep = new IpReputationStore({ getDb });
  for (const rep of plan.ipReputation) {
    const cur = await ipRep.get(rep.ip);
    const runIds = [...new Set([...(cur?.runIds || []), plan.runId])].sort();
    await ipRep.save({ ...rep, runIds, runId: cur?.runId ?? plan.runId, simulated: true });
  }
  if (provision) for (const identity of plan.identities) await identities.provision(identity);
  const groundTruth = new GroundTruthStore({ getDb });
  for (const label of plan.labels) await groundTruth.record(label);
  let produced = 0;
  for (const event of plan.events) {
    await produce(AUTH_TOPIC, event.sellerId, event);   // key = sellerId: per-seller order on one partition
    produced++;
  }
  return { produced };
}
