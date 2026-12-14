// backend/services/ato/campaigns/detect.js
/**
 * Campaign clustering (plan ATO-4 ruling 14). Pure: the same rows give the same campaigns, in any order. Edges are
 * account -> infrastructure (keyed hashes) per qualifying event; a shared-infrastructure row is one infrastructure key with
 * the latest edge per (account, edge kind) (`ts` = last seen, `first` = first seen when the graph kept it); a row is a SEED
 * when its kind's rule from ato-campaign-v1 holds; accounts that share any seed are unioned; a component of >= minMembers
 * accounts is a campaign.
 * Id (amendment C-F-S2, Task 9 review fix 1): ACX-<sha256("campaign:" + the EARLIEST seed key)>, a seed dated by when
 * its rule FIRST HELD: the minAccounts-th smallest first-seen time among its qualifying accounts (each account's first
 * qualifying edge), then by key. Not its oldest edge: a payout account or device one account has used for months only
 * becomes a seed when a second account joins it, so it cannot rename a campaign that already existed. A campaign that
 * later gains a seed (even one whose key sorts first) keeps its id; two campaigns that merge keep the older one's id
 * (the service closes the other as superseded).
 * Label-blind: no ground truth, no simulator vocabulary. Members are resolved back to account ids in process only.
 */
import { createHash } from 'crypto';
import { INFRA_EDGE_OF } from '../../../agents/core/account-security/infra-edges.js';
import { CAMPAIGN_ID_PREFIX } from '../constants.js';

// the one event -> edge map (F5, final fix minor 2), shared with the real-time counters
const EDGE_OF = Object.freeze(Object.fromEntries(Object.entries(INFRA_EDGE_OF).map(([type, m]) => [type, Object.freeze(Object.entries(m))])));
const minOf = (xs) => xs.filter(Boolean).sort()[0];
const maxOf = (xs) => xs.filter(Boolean).sort().at(-1);

export const campaignIdFor = (seedKey) => `${CAMPAIGN_ID_PREFIX}${createHash('sha256').update(`campaign:${seedKey}`).digest('hex').slice(0, 12).toUpperCase()}`;

export function edgesFromEvents(events, { hasher, accountField = 'sellerId' }) {
  const edges = [];
  const accountIdOf = new Map();
  const runOf = new Map();
  for (const e of events) {
    const specs = EDGE_OF[e.type];
    if (!specs || e.blocked) continue;
    const account = hasher.key('account', e[accountField]);
    if (!account) continue;
    accountIdOf.set(account, e[accountField]);
    runOf.set(account, { runId: e.runId ?? null, simulated: e.simulated === true });
    for (const [kind, edge] of specs) {
      const infra = kind === 'ip' ? hasher.key('ip', e.ip) : kind === 'asn' ? hasher.key('asn', e.asn) : kind === 'device' ? (e.deviceKey ?? null) : (e.bankKey ?? null);
      if (infra) edges.push({ account, infra, kind, edge, net: kind === 'ip' || kind === 'asn' ? (e.networkType ?? null) : null, ts: e.ts });
    }
  }
  return { edges, accountIdOf, runOf };
}

/** One row per (account, edge kind, infrastructure) with the first and last time seen (what the graph MERGE keeps). */
export function aggregateEdges(edges) {
  const m = new Map();
  for (const x of edges) {
    const k = `${x.account}|${x.edge}|${x.infra}`;
    const p = m.get(k);
    if (!p) m.set(k, { account: x.account, infra: x.infra, kind: x.kind, edge: x.edge, net: x.net, firstTs: x.ts, lastTs: x.ts });
    else { if (x.ts < p.firstTs) p.firstTs = x.ts; if (x.ts > p.lastTs) p.lastTs = x.ts; if (x.net) p.net = x.net; }
  }
  return [...m.values()];
}

/** The shared-infrastructure rows the Neo4j query returns, computed in process (memory graph, tests). */
export function sharedInfraRows(aggregated, { sinceIso, maxShare }) {
  const byInfra = new Map();
  for (const a of aggregated) {
    if (a.lastTs < sinceIso) continue;
    const r = byInfra.get(a.infra) ?? { infra: a.infra, kind: a.kind, net: a.net ?? null, users: [] };
    if (a.net) r.net = a.net;
    r.users.push({ account: a.account, edge: a.edge, ts: a.lastTs, first: a.firstTs });
    byInfra.set(a.infra, r);
  }
  return [...byInfra.values()].filter(r => { const n = new Set(r.users.map(u => u.account)).size; return n >= 2 && n <= maxShare; })
    .sort((a, b) => (a.infra < b.infra ? -1 : 1));
}

export function seedAccounts(row, config, nowMs) {
  const s = config.seeds[row.kind];
  if (!s || s.reportOnly) return null;
  if (s.networkTypes && !s.networkTypes.includes(row.net)) return null;
  const since = nowMs - s.windowMinutes * 60000;
  const accounts = new Set(row.users.filter(u => s.edges.includes(u.edge) && Date.parse(u.ts) >= since && Date.parse(u.ts) <= nowMs).map(u => u.account));
  return accounts.size >= s.minAccounts ? accounts : null;
}

/** The seed whose rule held first, then the key: the seed that names a campaign (C-F-S2, review fix 1). */
const byHeldThenKey = (a, b) => (a.heldTs < b.heldTs ? -1 : a.heldTs > b.heldTs ? 1 : a.row.infra < b.row.infra ? -1 : 1);

export function detectCampaigns(rows, { config, nowIso, accountIdOf = new Map(), runOf = new Map() }) {
  const nowMs = Date.parse(nowIso);
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); };
  const seeds = [];
  // Only accounts present in the read window seed or join a campaign (the graph may hold older or foreign-keyed nodes);
  // accounts sharing the seed outside the window are counted as unresolvedMembers, never listed.
  for (const full of rows) {
    const row = { ...full, users: full.users.filter(u => accountIdOf.has(u.account)) };
    const outside = new Set(full.users.filter(u => !accountIdOf.has(u.account)).map(u => u.account));
    const acc = seedAccounts(row, config, nowMs);
    if (!acc) continue;
    const list = [...acc].sort();
    for (const a of list) if (!parent.has(a)) parent.set(a, a);
    for (const a of list.slice(1)) union(list[0], a);
    const s = config.seeds[row.kind];
    const users = row.users.filter(u => acc.has(u.account) && s.edges.includes(u.edge));
    // each qualifying account's first qualifying edge; the rule first held at the minAccounts-th of them
    const firstOf = new Map();
    for (const u of users) { const f = u.first ?? u.ts; if (!firstOf.has(u.account) || f < firstOf.get(u.account)) firstOf.set(u.account, f); }
    const firsts = [...firstOf.values()].sort();
    seeds.push({ row, accounts: list, outside, heldTs: firsts[Math.min(s.minAccounts, firsts.length) - 1], firstTs: firsts[0], lastTs: maxOf(users.map(u => u.ts)) });
  }
  const groups = new Map();
  for (const s of seeds) { const r = find(s.accounts[0]); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(s); }
  const out = [];
  for (const group of groups.values()) {
    const keys = [...new Set(group.flatMap(s => s.accounts))].sort();
    if (keys.length < config.graph.minMembers) continue;
    const resolved = keys.map(k => accountIdOf.get(k));
    const outside = new Set(group.flatMap(s => [...s.outside]));
    const runs = keys.map(k => runOf.get(k) ?? { runId: null, simulated: false });
    const runIdSet = new Set(runs.map(r => r.runId));
    const seedKey = [...group].sort(byHeldThenKey)[0].row.infra;
    out.push({
      campaignId: campaignIdFor(seedKey),
      members: [...resolved].sort().slice(0, config.graph.maxMembers),
      unresolvedMembers: outside.size,
      infrastructure: group.map(s => ({ kind: s.row.kind, key: s.row.infra, net: s.row.kind === 'ip' ? (s.row.net ?? null) : null })).sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, 200),
      links: group.flatMap(s => s.accounts.map(a => accountIdOf.get(a)).filter(Boolean).map(member => ({ member, key: s.row.infra }))).slice(0, 500),
      seedKinds: [...new Set(group.map(s => s.row.kind))].sort(),
      firstSeenAt: minOf(group.map(s => s.firstTs)),
      lastSeenAt: maxOf(group.map(s => s.lastTs)),
      // the same rule as the store's singleRunId (final fix minor 5): one run, every member simulated
      runId: runIdSet.size === 1 && runs.every(r => r.simulated) ? [...runIdSet][0] : null,
      // C-F-S3: every member run, so each run's cleanup finds (and detaches or deletes) the campaign
      runIds: [...new Set(runs.map(r => r.runId).filter(Boolean))].sort().slice(0, 50),   // the store bound
      simulated: runs.every(r => r.simulated)
    });
  }
  return out.sort((a, b) => (a.campaignId < b.campaignId ? -1 : 1));
}
