// backend/agents/core/payment-risk/campaign-detect.js
/**
 * Cross-account campaign detection (plan P4 ruling 13). Pure, domain-neutral. Input rows carry keyed infrastructure keys only
 * (`keys` from the wiring's infraKeysOf). Edges: account -> card | device | ip | shipping (BIN is a counter kind, never a
 * graph edge: one BIN legitimately serves thousands of accounts). A keyed value shared by 2..maxShare accounts is a SEED
 * when, inside its window, at least minAccounts accounts used it (graph.seeds; 'ip' is report-only). Accounts sharing any
 * seed are unioned; a campaign needs minMembers accounts. Its id is named by the seed whose rule held first (the
 * minAccounts-th smallest first use; ties by key), so a later seed with older edges never renames it. ACTIVE while the
 * last member activity is < activeHours old, else CLOSED stale.
 */
import { campaignIdFor } from './campaign-ids.js';
import { infraKindOf } from './hashing.js';

export const GRAPH_KINDS = Object.freeze(['card', 'device', 'ip', 'shipping']);
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const minOf = (xs) => xs.reduce((a, b) => (a <= b ? a : b));
const maxOf = (xs) => xs.reduce((a, b) => (a >= b ? a : b));

export function edgesOf(rows) {
  const out = [];
  for (const r of rows) {
    const account = r?.keys?.account;
    if (!account || typeof r.ts !== 'string') continue;
    for (const kind of GRAPH_KINDS) { const infra = r.keys[kind]; if (infra) out.push({ account, kind, infra, ts: r.ts }); }
  }
  return out;
}

export function aggregateEdges(edges) {
  const m = new Map();
  for (const e of edges) {
    const k = `${e.account}|${e.infra}`;
    const p = m.get(k);
    if (!p) m.set(k, { account: e.account, kind: e.kind, infra: e.infra, firstTs: e.ts, lastTs: e.ts });
    else { if (e.ts < p.firstTs) p.firstTs = e.ts; if (e.ts > p.lastTs) p.lastTs = e.ts; }
  }
  return [...m.values()].sort((a, b) => (a.infra < b.infra ? -1 : a.infra > b.infra ? 1 : a.account < b.account ? -1 : 1));
}

export function sharedInfraRows(aggregated, { sinceIso, maxShare }) {
  const by = new Map();
  for (const a of aggregated) {
    if (a.lastTs < sinceIso) continue;
    if (!by.has(a.infra)) by.set(a.infra, { infra: a.infra, kind: a.kind, users: [] });
    by.get(a.infra).users.push({ account: a.account, first: a.firstTs, last: a.lastTs });
  }
  return [...by.values()].filter(r => { const n = new Set(r.users.map(u => u.account)).size; return n >= 2 && n <= maxShare; }).sort((a, b) => (a.infra < b.infra ? -1 : 1));
}

function seedOf(row, graph, nowMs, accountsInWindow) {
  if (graph.reportOnly?.includes(row.kind)) return null;
  const s = graph.seeds[row.kind];
  if (!s) return null;
  const since = new Date(nowMs - s.windowDays * DAY).toISOString();
  const users = row.users.filter(u => accountsInWindow.has(u.account) && u.last >= since);
  const firstOf = new Map();
  for (const u of users) if (!firstOf.has(u.account) || u.first < firstOf.get(u.account)) firstOf.set(u.account, u.first);
  if (firstOf.size < s.minAccounts) return null;
  const firsts = [...firstOf.values()].sort();
  return { infra: row.infra, kind: row.kind, accounts: [...firstOf.keys()].sort(), heldTs: firsts[s.minAccounts - 1], firstTs: firsts[0], lastTs: maxOf(users.map(u => u.last)) };
}

export function detectCampaigns(shared, { graph, nowIso, keyId, version, accountsInWindow, runOfAccount = new Map(), checkoutsOfAccount = new Map() }) {
  const nowMs = Date.parse(nowIso);
  const seeds = shared.map(r => seedOf(r, graph, nowMs, accountsInWindow)).filter(Boolean);
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); };
  for (const s of seeds) { for (const a of s.accounts) if (!parent.has(a)) parent.set(a, a); for (const a of s.accounts.slice(1)) union(s.accounts[0], a); }
  const groups = new Map();
  for (const s of seeds) { const r = find(s.accounts[0]); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(s); }
  const out = [];
  for (const group of groups.values()) {
    const accounts = [...new Set(group.flatMap(s => s.accounts))].sort();
    if (accounts.length < graph.minMembers) continue;
    const naming = [...group].sort((a, b) => (a.heldTs < b.heldTs ? -1 : a.heldTs > b.heldTs ? 1 : a.infra < b.infra ? -1 : 1))[0];
    const lastSeenAt = maxOf(group.map(s => s.lastTs));
    const active = Date.parse(lastSeenAt) >= nowMs - graph.activeHours * HOUR;
    const members = accounts.slice(0, graph.maxMembers).map(k => ({ key: k, runId: runOfAccount.get(k)?.runId ?? null }));
    const checkouts = accounts.flatMap(k => checkoutsOfAccount.get(k) ?? []).slice(0, 100);
    out.push({
      campaignId: campaignIdFor(naming.infra), status: active ? 'ACTIVE' : 'CLOSED', ...(active ? {} : { closedReason: 'stale' }),
      version, keyId, members, infrastructure: group.map(s => ({ kind: infraKindOf(s.infra), key: s.infra })).sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, 200),
      seedKinds: [...new Set(group.map(s => s.kind))].sort(), checkouts,
      firstSeenAt: minOf(group.map(s => s.firstTs)), lastSeenAt, detectedAt: nowIso, updatedAt: nowIso,
      simulated: accounts.every(k => runOfAccount.get(k)?.simulated === true)
    });
  }
  return out.sort((a, b) => (a.campaignId < b.campaignId ? -1 : 1));
}
