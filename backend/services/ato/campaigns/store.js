// backend/services/ato/campaigns/store.js
/** ato_campaigns (migration 025; plan ATO-4 rulings 14, 21). Every row is validated: ACX- ids, known kinds, keyed hashes
 *  only (never a raw IP, token or fingerprint), bounded lists. Listings bound lastSeenAt in the WHERE clause; the active
 *  read is exhaustive. Members are seller ids (admin-only routes serve them). A row carries `runIds` (every run whose
 *  accounts it spans) so run cleanup can detach one run (C-F-S3), and `runId` only for a wholly simulated single-run
 *  campaign (singleRunId: the detector's rule, final fix minor 5).
 *  Optional fields (Task 9): `keyId` (the non-reversible id of the infrastructure hash key that produced the row, C-F-S1),
 *  and on a CLOSED row `closedReason` ('stale' | 'superseded') and `supersededBy` (the surviving campaign id, C-F-S2). */
import { queryAllWhere, rowData, isIsoTs } from '../../../agents/core/account-security/fields.js';
import { INFRA_KINDS, INFRA_KEY_RE } from '../../../agents/core/account-security/infra-hash.js';
import { NETWORK_KINDS } from './kinds.js';
import { CAMPAIGN_ID_RE, CAMPAIGN_STATUSES, SELLER_ID_RE, RUN_ID_RE } from '../constants.js';

export const CAMPAIGN_TABLE = 'ato_campaigns';
const PK = 'campaign_id';
const bad = (why) => Object.assign(new Error(`invalid campaign: ${why}`), { code: 'campaign_invalid' });
const NETS = new Set([null, ...NETWORK_KINDS]);
const MAX_RUNS = 50;
const KEY_ID_RE = /^[0-9a-f]{8}$/;
export const CLOSED_REASONS = Object.freeze(['stale', 'superseded']);
const byLastDesc = (a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)) || a.campaignId.localeCompare(b.campaignId);

/** The run ids of a row: `runIds` when present, else the single `runId` (older rows), deduplicated, in order. */
export function campaignRunIds(c) {
  const ids = Array.isArray(c?.runIds) ? c.runIds : (c?.runId ? [c.runId] : []);
  return [...new Set(ids)];
}

/** The single-run tag (final fix minor 5): the run id only when the campaign is wholly simulated and spans exactly one run
 *  (the detector's rule: all members simulated, one run); null for a mixed, multi-run or real campaign. Derived from
 *  runIds and simulated on every write, never taken from the caller. */
export const singleRunId = (runIds, simulated) => (simulated === true && runIds.length === 1 ? runIds[0] : null);

/** The optional fields of `c` that are set (absent ones stay absent from the row). */
const optional = (c, fields) => Object.fromEntries(fields.filter(f => c?.[f] !== undefined && c?.[f] !== null).map(f => [f, c[f]]));

export function validateCampaign(c) {
  if (!c || !CAMPAIGN_ID_RE.test(String(c.campaignId))) throw bad('id');
  if (!CAMPAIGN_STATUSES.includes(c.status)) throw bad('status');
  if (!Array.isArray(c.members) || c.members.length > 200 || c.members.some(m => !SELLER_ID_RE.test(String(m)))) throw bad('members');
  if (!Array.isArray(c.infrastructure) || c.infrastructure.length > 200 || c.infrastructure.some(i => !INFRA_KINDS.includes(i?.kind) || !INFRA_KEY_RE.test(String(i?.key)) || !String(i.key).startsWith(`${i.kind}:`) || !NETS.has(i.net ?? null))) throw bad('infrastructure');
  if (!Array.isArray(c.links) || c.links.length > 500 || c.links.some(l => !SELLER_ID_RE.test(String(l?.member)) || !INFRA_KEY_RE.test(String(l?.key)))) throw bad('links');
  for (const f of ['firstSeenAt', 'lastSeenAt', 'detectedAt', 'updatedAt']) if (!isIsoTs(c[f])) throw bad(f);
  if (c.version !== undefined && (typeof c.version !== 'string' || !/^[\w.-]{1,64}$/.test(c.version))) throw bad('version');
  if (c.seedKinds !== undefined && (!Array.isArray(c.seedKinds) || c.seedKinds.length > INFRA_KINDS.length || c.seedKinds.some(k => !INFRA_KINDS.includes(k)))) throw bad('seedKinds');
  if (c.unresolvedMembers !== undefined && (!Number.isInteger(c.unresolvedMembers) || c.unresolvedMembers < 0)) throw bad('unresolvedMembers');
  if (c.runId !== null && c.runId !== undefined && !RUN_ID_RE.test(String(c.runId))) throw bad('runId');
  if (c.runIds !== undefined && (!Array.isArray(c.runIds) || c.runIds.length > MAX_RUNS || c.runIds.some(r => !RUN_ID_RE.test(String(r))))) throw bad('runIds');
  if (c.keyId !== undefined && !KEY_ID_RE.test(String(c.keyId))) throw bad('keyId');
  if (c.closedReason !== undefined && (c.status !== 'CLOSED' || !CLOSED_REASONS.includes(c.closedReason))) throw bad('closedReason');
  if (c.supersededBy !== undefined && (c.status !== 'CLOSED' || !CAMPAIGN_ID_RE.test(String(c.supersededBy)) || c.supersededBy === c.campaignId)) throw bad('supersededBy');
  return c;
}

export class CampaignStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async upsert(c) {
    const runIds = campaignRunIds(c);
    // Whitelisted fields only: nothing a caller adds ever reaches the table.
    const row = validateCampaign({
      campaignId: c?.campaignId, status: c?.status, version: c?.version, members: c?.members, memberCount: c?.members?.length ?? 0,
      infrastructure: c?.infrastructure, links: c?.links, seedKinds: c?.seedKinds,
      firstSeenAt: c?.firstSeenAt, lastSeenAt: c?.lastSeenAt, detectedAt: c?.detectedAt, updatedAt: c?.updatedAt,
      unresolvedMembers: c?.unresolvedMembers ?? 0, runId: singleRunId(runIds, c?.simulated), runIds, simulated: c?.simulated === true,
      ...optional(c, ['keyId', 'closedReason', 'supersededBy'])
    });
    await this.getDb().insert(CAMPAIGN_TABLE, PK, row.campaignId, row);   // insert upserts on an existing id (db_ops)
    return row;
  }

  async get(id) { return CAMPAIGN_ID_RE.test(String(id)) ? rowData(await this.getDb().getById(CAMPAIGN_TABLE, PK, id)) : null; }

  async listSince({ sinceIso, status = null, limit = 500 }) {
    if (!isIsoTs(sinceIso)) throw bad('sinceIso');
    if (status !== null && status !== undefined && !CAMPAIGN_STATUSES.includes(status)) throw bad('status');
    limit = Math.min(500, Math.max(1, Math.trunc(Number(limit)) || 500));
    const where = ["data->>'lastSeenAt' >= ?"];
    const params = [sinceIso];
    if (status) { where.unshift("data->>'status' = ?"); params.unshift(status); }
    const rows = (await this.getDb().query(CAMPAIGN_TABLE, where.join(' AND '), params, limit + 1)).map(rowData)
      .filter(c => c && c.lastSeenAt >= sinceIso && (!status || c.status === status));
    return { campaigns: rows.sort(byLastDesc).slice(0, limit), truncated: rows.length > limit };
  }

  /** CLOSED campaigns last updated at or after sinceIso (exhaustive; a closed row's updatedAt is when it closed). */
  async listClosedSince(sinceIso) {
    if (!isIsoTs(sinceIso)) throw bad('sinceIso');
    return queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->>'status' = ? AND data->>'updatedAt' >= ?", ['CLOSED', sinceIso], (c) => c.status === 'CLOSED' && c.updatedAt >= sinceIso);
  }

  async listActiveSince(sinceIso) {
    const rows = await queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->>'status' = ? AND data->>'lastSeenAt' >= ?", ['ACTIVE', sinceIso], (c) => c.status === 'ACTIVE' && c.lastSeenAt >= sinceIso);
    return rows.sort(byLastDesc);
  }

  /** Every campaign whose runIds contain `runId` (exhaustive; the store always writes runIds). */
  listByRun(runId) { return this.listSpanningRun(runId); }

  listSpanningRun(runId) {
    if (!RUN_ID_RE.test(String(runId))) throw bad('runId');
    return queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->'runIds' @> ?::jsonb", [JSON.stringify([runId])], (c) => campaignRunIds(c).includes(runId));
  }
}
