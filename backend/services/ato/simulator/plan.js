// backend/services/ato/simulator/plan.js
/**
 * One simulator run as a pure, seeded plan (R10): identities, IP reputation, benign events (history + live window),
 * campaign events and ground-truth labels. Same (seed, anchor, sellers, minutes, historyDays, campaigns) -> identical
 * plan. The coverage passes (ensureMethodCoverage, then ensureDiversity, over the sellerId-sorted personas) and the
 * IP allocation order (members, then benign, then campaigns in PROCESS_ORDER) are part of that definition (F10),
 * so the input order of sellers does not matter. Events come out ts-ordered (globally, hence per seller): the runner
 * publishes them in this order and ingestion relies on insertion order tracking ts. Nothing here touches the database
 * or Kafka (runner.js writes it).
 */
import { DEFAULT_WORLD_SEED, RUN_ID_RE, SELLER_ID_RE } from '../constants.js';
import { createRng, hashInt } from './rng.js';
import { IpAllocator, reputationFor } from './ip-pool.js';
import { personaFor, ensureMethodCoverage, ensureDiversity } from './personas.js';
import { PlanBuilder, MIN, DAY, bankFor, fingerprintFor, phoneFor } from './plan-builder.js';
import { planBenign } from './benign.js';
import { CAMPAIGNS } from './campaigns.js';
import { ATTACK_TYPES, ALL_ATTACK_TYPES } from './ground-truth-store.js';

export const CAMPAIGN_TYPES = ATTACK_TYPES;   // the default set (unchanged since ATO-1)
export const RING_CAMPAIGN = 'takeover_ring';
export const OPT_IN_CAMPAIGN_TYPES = Object.freeze([RING_CAMPAIGN]);
export const ALL_CAMPAIGN_TYPES = ALL_ATTACK_TYPES;
export const MIN_SELLERS_WITH_CAMPAIGNS = 8;
// Campaigns with target constraints go first so their eligible accounts are still free.
// The ring goes last, so adding it never changes which accounts the five default campaigns pick (their RNG streams and
// the IP allocation before it are untouched).
const PROCESS_ORDER = Object.freeze(['mfa_fatigue', 'sim_swap', 'credential_stuffing', 'phishing', 'session_hijack', RING_CAMPAIGN]);
const iso = (ms) => new Date(ms).toISOString();

// Every address comes from the plan's one IpAllocator (fix round 1): VPN and Tor exits are shared by several sellers,
// offices by their staff, and attacker infrastructure is drawn later from the same spans.
function memberFor(seller, persona, runId, alloc) {
  const id = seller.sellerId;
  return {
    seller: { sellerId: id, country: seller.country ?? null },
    persona,
    fingerprints: Array.from({ length: persona.deviceCount }, (_, i) => fingerprintFor(runId, `${id}:${i}`)),
    homeIp: alloc.ip('residential', `home:${id}`),
    mobileIp: alloc.ip('mobile', `mobile:${id}`),
    vpnIp: alloc.ip('vpn', `exit:${hashInt(`vpn:${id}`) % 40}`),
    torIp: alloc.ip('tor', `exit:${hashInt(`tor:${id}`) % 20}`),
    officeIp: persona.office ? alloc.ip('residential', persona.office) : null
  };
}

function identityFor(m, runId, historyFrom) {
  const id = m.seller.sellerId;
  const method = m.persona.mfa;
  return {
    sellerId: id, country: m.seller.country ?? m.persona.home.country,
    email: `${id.toLowerCase()}@example.test`,
    phone: phoneFor(id),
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
  // M3: the benign bait and diversity need >= 6 days (conference days anchor-5/-4, chores from anchor-3).
  if (!Number.isInteger(historyDays) || historyDays < 6 || historyDays > 30) throw new Error('historyDays must be an integer 6-30');
  if (!Number.isFinite(anchorMs)) throw new Error('anchorMs must be a timestamp');
  const unknown = campaigns.filter(c => !ALL_CAMPAIGN_TYPES.includes(c));
  if (unknown.length) throw new Error(`unknown campaign(s): ${unknown.join(',')}`);
  if (!Array.isArray(sellers) || sellers.length === 0) throw new Error('sellers must be a non-empty array');
  for (const s of sellers) if (!SELLER_ID_RE.test(String(s?.sellerId))) throw new Error('invalid sellerId');
  if (campaigns.length && sellers.length < MIN_SELLERS_WITH_CAMPAIGNS) throw new Error(`campaigns need at least ${MIN_SELLERS_WITH_CAMPAIGNS} sellers`);

  // Code-point order (not localeCompare): identical on every host whatever its locale/ICU data.
  const sorted = [...sellers].sort((a, b) => (a.sellerId < b.sellerId ? -1 : a.sellerId > b.sellerId ? 1 : 0));
  const personas = ensureDiversity(ensureMethodCoverage(sorted.map(s => personaFor(s, worldSeed))));
  const alloc = new IpAllocator();
  const members = sorted.map((seller, i) => memberFor(seller, personas[i], runId, alloc));
  const liveTo = anchorMs;
  const liveFrom = anchorMs - minutes * MIN;
  const historyFrom = liveFrom - historyDays * DAY;

  const b = new PlanBuilder({ runId, idPrefix });
  const { mfaTimeline } = planBenign(b, { members, seed, idPrefix, fromMs: historyFrom, toMs: liveTo, alloc });
  // The account's MFA method at a ts (benign switches included), and whether it changes inside a span (re-review N2).
  const methodAt = (sellerId, ts) => (mfaTimeline.get(sellerId) || []).filter(x => x.ts <= ts).at(-1)?.method ?? 'none';
  const methodStable = (sellerId, from, to) => !(mfaTimeline.get(sellerId) || []).some(x => x.ts >= from && x.ts <= to);
  const taken = new Set();
  const campaignRuns = [];
  const skipped = [];
  for (const type of PROCESS_ORDER) {
    if (!campaigns.includes(type)) continue;
    const campaignId = `CMP-${idPrefix}-${type}`;
    const res = CAMPAIGNS[type](b, { members, rng: createRng(`campaign:${seed}:${idPrefix}:${type}`), campaignId, liveFrom, liveTo, taken, runId, alloc, methodAt, methodStable });
    if (res.skipped) skipped.push({ campaignId, type, reason: res.skipped });
    else campaignRuns.push({ campaignId, type, targets: res.targets });
  }
  const { events, labels } = b.finalize({ initialMfa: new Map(members.map(m => [m.seller.sellerId, m.persona.mfa])) });
  return {
    runId, idPrefix, seed, worldSeed,
    windows: { historyFrom: iso(historyFrom), liveFrom: iso(liveFrom), anchor: iso(anchorMs) },
    sellers: sorted.map(s => s.sellerId),
    identities: members.map(m => identityFor(m, runId, historyFrom)),
    ipReputation: [...new Set(events.map(e => e.ip).filter(Boolean))].sort().map(reputationFor).filter(Boolean),
    events, labels, campaigns: campaignRuns, skipped
  };
}
