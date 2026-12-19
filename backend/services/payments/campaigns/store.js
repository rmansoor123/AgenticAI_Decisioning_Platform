// backend/services/payments/campaigns/store.js — pay_campaigns (plan P4 rulings 13-14, 23). Keyed infrastructure keys only:
// members are account infra keys with their run tag, infrastructure is { kind, key }, checkouts are CHK- ids (admin views
// only). Whitelisted fields, validated before every write; bounded lists. Limited reads bound lastSeenAt / updatedAt in the
// WHERE clause; per-run and ACTIVE reads are exhaustive (queryAllWhere never truncates).
import { rowData, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { CAMPAIGN_ID_RE } from '../../../agents/core/payment-risk/campaign-ids.js';
import { INFRA_KEY_RE, infraKindOf, INFRA_KINDS } from '../../../agents/core/payment-risk/hashing.js';
import { RUN_ID_RE, TS_RE, CHECKOUT_ID_RE } from '../constants.js';
import { INTELLIGENCE_TABLES } from '../tables.js';

export const CAMPAIGN_TABLE = 'pay_campaigns';
const PK = INTELLIGENCE_TABLES.pay_campaigns;
export const CAMPAIGN_VERSION = 'pay-campaign-v1';
export const CAMPAIGN_STATUSES = Object.freeze(['ACTIVE', 'CLOSED']);
export const CLOSED_REASONS = Object.freeze(['stale', 'superseded', 'below_min_members']);   // A17: a detach left it under graph.minMembers
export const CAMPAIGN_LIMITS = Object.freeze({ members: 200, infrastructure: 200, checkouts: 100, runIds: 50, seedKinds: 6 });
const KEY_ID_RE = /^[0-9a-f]{8}$/;
const bad = (field) => Object.assign(new Error(`campaign_invalid:${field}`), { code: `campaign_invalid:${field}` });
const runOk = (r) => r === null || RUN_ID_RE.test(String(r));
const byLastDesc = (a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)) || String(a.campaignId).localeCompare(String(b.campaignId));

export const runIdsOf = (c) => [...new Set([...(c.members || []).map(m => m.runId), ...(c.checkouts || []).map(x => x.runId)].filter(r => typeof r === 'string'))].sort().slice(0, CAMPAIGN_LIMITS.runIds);

export function validateCampaign(c) {
  if (!c || !CAMPAIGN_ID_RE.test(String(c.campaignId))) throw bad('campaignId');
  if (!CAMPAIGN_STATUSES.includes(c.status)) throw bad('status');
  if (c.status === 'CLOSED' && !CLOSED_REASONS.includes(c.closedReason)) throw bad('closedReason');
  if (c.closedReason === 'superseded' && !CAMPAIGN_ID_RE.test(String(c.supersededBy))) throw bad('supersededBy');
  if (c.version !== CAMPAIGN_VERSION) throw bad('version');
  if (!KEY_ID_RE.test(String(c.keyId))) throw bad('keyId');
  if (!Array.isArray(c.members) || c.members.length > CAMPAIGN_LIMITS.members || c.members.some(m => infraKindOf(m?.key) !== 'account' || !runOk(m.runId ?? null))) throw bad('members');
  if (!Array.isArray(c.infrastructure) || c.infrastructure.length > CAMPAIGN_LIMITS.infrastructure || c.infrastructure.some(i => !INFRA_KEY_RE.test(String(i?.key)) || infraKindOf(i.key) !== i.kind || i.kind === 'account')) throw bad('infrastructure');
  if (!Array.isArray(c.seedKinds) || c.seedKinds.length > CAMPAIGN_LIMITS.seedKinds || c.seedKinds.some(k => !INFRA_KINDS.includes(k))) throw bad('seedKinds');
  if (!Array.isArray(c.checkouts) || c.checkouts.length > CAMPAIGN_LIMITS.checkouts || c.checkouts.some(x => !CHECKOUT_ID_RE.test(String(x?.checkoutId)) || /\d{13,}/.test(String(x.checkoutId)) || !runOk(x.runId ?? null))) throw bad('checkouts');
  for (const f of ['firstSeenAt', 'lastSeenAt', 'detectedAt', 'updatedAt']) if (!TS_RE.test(String(c[f]))) throw bad(f);
  return c;
}

export class CampaignStore {
  constructor({ getDb }) { this.getDb = getDb; }

  /** Whitelisted fields only: nothing a caller adds (a buyer id, a pattern name) ever reaches the table. */
  async upsert(c) {
    const members = (c?.members || []).map(m => ({ key: m?.key, runId: m?.runId ?? null }));
    const checkouts = (c?.checkouts || []).map(x => ({ checkoutId: x?.checkoutId, runId: x?.runId ?? null }));
    const runIds = runIdsOf({ members, checkouts });
    const simulated = c?.simulated === true;
    const row = validateCampaign({
      campaignId: c?.campaignId, status: c?.status, version: c?.version, keyId: c?.keyId,
      members, memberCount: members.length, infrastructure: (c?.infrastructure || []).map(i => ({ kind: i?.kind, key: i?.key })),
      seedKinds: [...(c?.seedKinds || [])], checkouts, checkoutCount: checkouts.length,
      firstSeenAt: c?.firstSeenAt, lastSeenAt: c?.lastSeenAt, detectedAt: c?.detectedAt, updatedAt: c?.updatedAt,
      runIds, runId: simulated && runIds.length === 1 ? runIds[0] : null, simulated,
      ...(c?.closedReason ? { closedReason: c.closedReason } : {}), ...(c?.supersededBy ? { supersededBy: c.supersededBy } : {})
    });
    await this.getDb().insert(CAMPAIGN_TABLE, PK, row.campaignId, row);   // insert upserts on an existing id (db_ops)
    return row;
  }

  async get(id) { return CAMPAIGN_ID_RE.test(String(id)) ? rowData(await this.getDb().getById(CAMPAIGN_TABLE, PK, id)) : null; }
  async delete(id) { if (CAMPAIGN_ID_RE.test(String(id))) await this.getDb().delete(CAMPAIGN_TABLE, PK, id); }

  async listSince({ sinceIso, status = null, limit = 500 }) {
    if (!TS_RE.test(String(sinceIso))) throw bad('sinceIso');
    if (status !== null && !CAMPAIGN_STATUSES.includes(status)) throw bad('status');
    const lim = Math.min(500, Math.max(1, Math.trunc(Number(limit)) || 500));
    const where = ["data->>'lastSeenAt' >= ?"];
    const params = [sinceIso];
    if (status) { where.unshift("data->>'status' = ?"); params.unshift(status); }
    const rows = (await this.getDb().query(CAMPAIGN_TABLE, where.join(' AND '), params, lim + 1)).map(rowData)
      .filter(c => c && c.lastSeenAt >= sinceIso && (!status || c.status === status));
    return { campaigns: rows.sort(byLastDesc).slice(0, lim), truncated: rows.length > lim };
  }

  async listActive() { return (await queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->>'status' = ?", ['ACTIVE'], (c) => c.status === 'ACTIVE')).sort(byLastDesc); }

  listClosedSince(sinceIso) {
    if (!TS_RE.test(String(sinceIso))) throw bad('sinceIso');
    return queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->>'status' = ? AND data->>'updatedAt' >= ?", ['CLOSED', sinceIso], (c) => c.status === 'CLOSED' && c.updatedAt >= sinceIso);
  }

  /** Every campaign whose runIds contain runId (exhaustive; GIN-indexed containment). */
  listSpanningRun(runId) {
    if (!RUN_ID_RE.test(String(runId))) throw bad('runId');
    return queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->'runIds' @> ?::jsonb", [JSON.stringify([runId])], (c) => runIdsOf(c).includes(runId));
  }

  /** The row without `runId`'s members, checkouts and run tag (pure; the caller upserts it). */
  detachRun(c, runId) {
    const members = (c.members || []).filter(m => m.runId !== runId);
    const checkouts = (c.checkouts || []).filter(x => x.runId !== runId);
    return { ...c, members, checkouts, memberCount: members.length, checkoutCount: checkouts.length, runIds: runIdsOf({ members, checkouts }) };
  }
}
