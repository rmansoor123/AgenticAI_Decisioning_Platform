// backend/services/ato/simulator/plan.js
/**
 * One simulator run as a pure, seeded plan (R10): identities, IP reputation, benign events (history + live window),
 * campaign events and ground-truth labels. Same (seed, anchor, sellers, minutes, historyDays, campaigns) -> identical
 * plan. The MFA coverage pass (ensureMethodCoverage over the sellerId-sorted personas) is part of that definition (F10),
 * so the input order of sellers does not matter. Events come out ts-ordered (globally, hence per seller): the runner
 * publishes them in this order and ingestion relies on insertion order tracking ts. Nothing here touches the database
 * or Kafka (runner.js writes it).
 */
import { DEFAULT_WORLD_SEED, RUN_ID_RE, SELLER_ID_RE } from '../constants.js';
import { createRng, hashInt } from './rng.js';
import { ipFor, reputationFor } from './ip-pool.js';
import { personaFor, ensureMethodCoverage } from './personas.js';
import { PlanBuilder, MIN, DAY, bankFor } from './plan-builder.js';
import { planBenign } from './benign.js';
import { CAMPAIGNS } from './campaigns.js';
import { ATTACK_TYPES } from './ground-truth-store.js';

export const CAMPAIGN_TYPES = ATTACK_TYPES;
export const MIN_SELLERS_WITH_CAMPAIGNS = 8;
// Campaigns with target constraints go first so their eligible accounts are still free.
const PROCESS_ORDER = Object.freeze(['mfa_fatigue', 'sim_swap', 'credential_stuffing', 'phishing', 'session_hijack']);
const iso = (ms) => new Date(ms).toISOString();

function memberFor(seller, persona, runId) {
  const id = seller.sellerId;
  return {
    seller: { sellerId: id, country: seller.country ?? null },
    persona,
    fingerprints: Array.from({ length: persona.deviceCount }, (_, i) => `fp:${runId}:${id}:${i}`),
    homeIp: ipFor('residential', hashInt(`res:${id}`) % 40000),
    mobileIp: ipFor('mobile', hashInt(`mob:${id}`) % 30000),
    vpnIp: ipFor('vpn', hashInt(`vpn:${id}`) % 2000),
    officeIp: persona.office ? ipFor('residential', 40000 + (hashInt(persona.office) % 100)) : null
  };
}

function identityFor(m, runId, historyFrom) {
  const id = m.seller.sellerId;
  const method = m.persona.mfa;
  return {
    sellerId: id, country: m.seller.country ?? m.persona.home.country,
    email: `${id.toLowerCase()}@example.test`,
    phone: `+1-555-${String(hashInt(`phone:${id}`) % 10000).padStart(4, '0')}`,
    mfa: method === 'none' ? { enabled: false, method: null, enrolledAt: null } : { enabled: true, method, enrolledAt: iso(historyFrom - 30 * DAY) },
    bank: bankFor(runId, id, 'initial', hashInt(`last4:${id}`)),
    passwordChangedAt: iso(historyFrom - 60 * DAY), state: 'ACTIVE', lockReason: null, watchUntil: null,
    runId, simulated: true, createdAt: iso(historyFrom)
  };
}

export function planRun({ runId, idPrefix = runId, seed, worldSeed = DEFAULT_WORLD_SEED, sellers, anchorMs, minutes, historyDays, campaigns = CAMPAIGN_TYPES }) {
  if (!RUN_ID_RE.test(String(runId))) throw new Error('invalid runId');
  if (!RUN_ID_RE.test(String(idPrefix))) throw new Error('invalid idPrefix');
  if (!Number.isInteger(seed)) throw new Error('seed must be an integer');
  if (!Number.isInteger(minutes) || minutes < 30 || minutes > 240) throw new Error('minutes must be an integer 30-240');
  if (!Number.isInteger(historyDays) || historyDays < 0 || historyDays > 30) throw new Error('historyDays must be an integer 0-30');
  if (!Number.isFinite(anchorMs)) throw new Error('anchorMs must be a timestamp');
  const unknown = campaigns.filter(c => !CAMPAIGN_TYPES.includes(c));
  if (unknown.length) throw new Error(`unknown campaign(s): ${unknown.join(',')}`);
  if (!Array.isArray(sellers) || sellers.length === 0) throw new Error('sellers must be a non-empty array');
  for (const s of sellers) if (!SELLER_ID_RE.test(String(s?.sellerId))) throw new Error('invalid sellerId');
  if (campaigns.length && sellers.length < MIN_SELLERS_WITH_CAMPAIGNS) throw new Error(`campaigns need at least ${MIN_SELLERS_WITH_CAMPAIGNS} sellers`);

  const sorted = [...sellers].sort((a, b) => a.sellerId.localeCompare(b.sellerId));
  const personas = ensureMethodCoverage(sorted.map(s => personaFor(s, worldSeed)));
  const members = sorted.map((seller, i) => memberFor(seller, personas[i], runId));
  const liveTo = anchorMs;
  const liveFrom = anchorMs - minutes * MIN;
  const historyFrom = liveFrom - historyDays * DAY;

  const b = new PlanBuilder({ runId, idPrefix });
  planBenign(b, { members, seed, idPrefix, fromMs: historyFrom, toMs: liveTo });
  const taken = new Set();
  const campaignRuns = [];
  const skipped = [];
  for (const type of PROCESS_ORDER) {
    if (!campaigns.includes(type)) continue;
    const campaignId = `CMP-${idPrefix}-${type}`;
    const res = CAMPAIGNS[type](b, { members, rng: createRng(`campaign:${seed}:${idPrefix}:${type}`), campaignId, liveFrom, liveTo, taken, runId });
    if (res.skipped) skipped.push({ campaignId, type, reason: res.skipped });
    else campaignRuns.push({ campaignId, type, targets: res.targets });
  }
  const { events, labels } = b.finalize();
  return {
    runId, idPrefix, seed, worldSeed,
    windows: { historyFrom: iso(historyFrom), liveFrom: iso(liveFrom), anchor: iso(anchorMs) },
    sellers: sorted.map(s => s.sellerId),
    identities: members.map(m => identityFor(m, runId, historyFrom)),
    ipReputation: [...new Set(events.map(e => e.ip).filter(Boolean))].sort().map(reputationFor).filter(Boolean),
    events, labels, campaigns: campaignRuns, skipped
  };
}
