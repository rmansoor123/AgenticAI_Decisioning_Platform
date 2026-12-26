// backend/services/kya/api.js — /api/kya (plan K1 R12, rulings 18, 22). Open: GET /status (whitelisted components; no key id)
// and GET /overview?hours= (counts only; hours snap up to 1/6/24/168/720; kept 20 s, one load at a time, 503
// overview_unavailable for 15 s after a failed one). Admin read token
// (X-Safety-Admin-Token): operators + KYB queue, operator detail, agents & keys, the key directory, mandates (masked
// principal), the request log (codes); K2: the verifications of agent checkouts (paged by a cursor), one with its actions, and
// the actions (without migration 031: 503 migration_031_missing, the K1 routes go on). Strict query validation (a repeated parameter arrives as an array: 400), codes-only
// errors, KYA OFF -> 503 with its reason (migration missing -> migrationRequired). K3 (plan Task 8a): farms, one farm, one operator's
// reputation (farms-api.js) and the committed benchmark reports; 503 migration_032_missing without 032. K4 (plan Task 4): the liability cases, one
// case and their sums (liability/views.js); 503 migration_033_missing without 033. K5: the figures of the page classifier. Read-only: the analyst
// mutations live in analyst-api.js. No WebSocket event.
import express from 'express';
import { requireSafetyAdminRead } from '../trust-safety/api/admin-auth.js';
import { OPERATOR_STATUSES, OPERATOR_ID_RE, AGENT_ID_RE, VERIFICATION_ID_RE, TS_RE } from './constants.js';
import { KYA_POLICY_IDS } from './policies/kya-pack.js';
import { TRUST_RESULTS } from '../../agents/core/agent-identity/reason-codes.js';
import { ingressStatus } from './ingress.js';
import { BadRequest, ApiError, servicesOf, createAnswers, undecodablePath } from './api-answers.js';
import { createOverviewLoader } from './overview-loader.js';
import { buildKyaOverview, OVERVIEW_HOURS, REQUEST_SCAN } from './overview.js';
import { intelligenceOf, listFarms, readFarm, readReputation } from './farms-api.js';
import { benchmarkReports, hijackEvaluation } from './benchmark-reports.js';
import { CAMPAIGN_STATUSES, FARM_ID_RE } from './k3-tables.js';
import { LIABILITY_STATUSES, LIABILITY_ID_RE } from './k4-tables.js';
import { CASES_PER_PAGE, liabilityOf, listCases, readCase, summarise } from './liability/views.js';
import { liabilityEvaluation } from './liability/evaluation-report.js';
import { operatorView, agentView, keyView, mandateView, mandateStatus, MANDATE_VIEW_STATUSES, requestView, keyDirectoryView, verificationView, actionView, highestLevel } from './views.js';
import {
  componentStatus, whitelist, hijackStatus, CORE_STATUS_KEYS, INGRESS_STATUS_KEYS, VERIFIER_STATUS_KEYS, NONCE_STATUS_KEYS, RATE_STATUS_KEYS, PUBLISHER_STATUS_KEYS, MONITOR_STATUS_KEYS,
  VERIFICATION_STATUS_KEYS, SETTLEMENT_STATUS_KEYS, HIJACK_STATUS_KEYS, INTELLIGENCE_STATUS_KEYS, REPUTATION_STATUS_KEYS, FARM_STATUS_KEYS, MODEL_STATUS_KEYS, LIABILITY_STATUS_KEYS
} from './status-view.js';

export const OVERVIEW_TTL_MS = 20000;
export const PAGE_MAX = 200;
const MAX_OFFSET = 10000;

/** One query parameter: `dflt` when absent, else a string that `read` accepts (it returns undefined to refuse). */
function param(q, name, dflt, rule, read) {
  if (q[name] === undefined) return dflt;
  const value = typeof q[name] === 'string' ? read(q[name]) : undefined;
  if (value === undefined) throw new BadRequest(`invalid ${name}${rule && `: ${rule}`}`);
  return value;
}
const intQ = (q, name, dflt, min, max) => param(q, name, dflt, `integer ${min}-${max}`, (s) => (/^\d{1,6}$/.test(s) && Number(s) >= min && Number(s) <= max ? Number(s) : undefined));
const enumQ = (q, name, dflt, allowed) => param(q, name, dflt, `one of ${allowed.join('|')}`, (s) => (allowed.includes(s) ? s : undefined));
const idQ = (q, name, re) => param(q, name, null, '', (s) => (re.test(s) ? s : undefined));
const pageQ = (q, dflt = 50) => { const limit = intQ(q, 'limit', dflt, 1, PAGE_MAX); const offset = intQ(q, 'offset', 0, 0, MAX_OFFSET); return (rows) => rows.slice(offset, offset + limit); };
const pathId = (req, name, re) => { const id = req.params[name]; if (typeof id !== 'string' || !re.test(id)) throw new BadRequest(`invalid ${name}`); return id; };
const operatorIdOf = (req) => pathId(req, 'operatorId', OPERATOR_ID_RE);
/** Where a page of verifications ended: `<ts>_<verificationId>` of its last row. New rows do not move the pages after it. */
const cursorOf = (v) => `${v.ts}_${v.verificationId}`;
const cursorQ = (q, time, id, re) => param(q, 'cursor', null, '', (s) => {
  const at = s.indexOf('_'); const c = { [time]: s.slice(0, at), [id]: s.slice(at + 1) };
  return at > 0 && TS_RE.test(c[time]) && Number.isFinite(Date.parse(c[time])) && re.test(c[id]) ? c : undefined;
});

/** Newest first by `at`, ties by id. */
const newestFirst = (at, id) => (a, b) => String(b[at]).localeCompare(String(a[at])) || String(a[id]).localeCompare(String(b[id]));

export function createKyaRouter({ getRuntime, adminRead = requireSafetyAdminRead(), now = Date.now, log = undefined, overviewWaitMs = undefined }) {
  const router = express.Router();
  const { fail, report } = createAnswers({ log });
  const overview = createOverviewLoader({ load: (hours, stores, reads) => buildKyaOverview({ stores, hours, nowMs: now(), campaigns: campaignsOf(), report, ...reads }), ttlMs: OVERVIEW_TTL_MS, now, report, waitMs: overviewWaitMs });
  const storesOf = () => servicesOf(getRuntime).stores;
  /** Not through the overview loader's sources: K3 may be off, and then farms are not counted. */
  const campaignsOf = () => getRuntime?.()?.intelligence?.stores?.campaigns ?? null;
  /** GET `path`: what `read` returns is the answer's data. */
  const get = (path, guards, read) => router.get(path, ...guards, async (req, res) => {
    try { res.json({ success: true, data: await read(req) }); } catch (err) { fail(res, err); }
  });
  const open = []; const admin = [adminRead];

  get('/status', open, () => {
    const rt = getRuntime?.() ?? null;
    const part = (live, keys) => (live ? componentStatus({}, live, keys, report) : null);
    return {
      core: whitelist(rt?.coreStatus ?? { enabled: false, reason: 'not_started' }, CORE_STATUS_KEYS),
      ingress: componentStatus(rt?.ingressStatus, { status: ingressStatus }, INGRESS_STATUS_KEYS, report),
      verifier: part(rt?.verifier, VERIFIER_STATUS_KEYS), replayStore: part(rt?.nonceStore, NONCE_STATUS_KEYS), rateLimits: part(rt?.rateLimiter, RATE_STATUS_KEYS), events: part(rt?.publisher, PUBLISHER_STATUS_KEYS),
      monitor: componentStatus(rt?.monitorStatus, rt?.monitor ?? null, MONITOR_STATUS_KEYS, report),
      verification: componentStatus(rt?.verificationStatus, rt?.services?.verification ?? null, VERIFICATION_STATUS_KEYS, report), settlement: part(rt?.services?.settlement, SETTLEMENT_STATUS_KEYS),
      hijack: componentStatus(rt?.verificationStatus, hijackStatus(rt?.services ?? {}), HIJACK_STATUS_KEYS, report),
      intelligence: componentStatus(rt?.intelligenceStatus, rt?.intelligence?.observer ?? null, INTELLIGENCE_STATUS_KEYS, report), reputation: part(rt?.intelligence?.reputation, REPUTATION_STATUS_KEYS), farms: part(rt?.intelligence?.farms, FARM_STATUS_KEYS), model: part(rt?.intelligence?.model, MODEL_STATUS_KEYS),
      liability: componentStatus(rt?.liabilityStatus, rt?.liability?.service ?? null, LIABILITY_STATUS_KEYS, report)
    };
  });

  get('/overview', open, (req) => {
    const asked = intQ(req.query, 'hours', 24, 1, OVERVIEW_HOURS.at(-1));
    const hours = OVERVIEW_HOURS.find(h => h >= asked);
    return overview.get(hours, storesOf());
  });

  get('/operators', admin, async (req) => {
    const status = enumQ(req.query, 'status', null, OPERATOR_STATUSES);
    const page = pageQ(req.query);
    const { operators } = storesOf();
    const rows = (await Promise.all((status ? [status] : OPERATOR_STATUSES).map(s => operators.listWhere('status', s)))).flat().sort(newestFirst('createdAt', 'operatorId'));
    const nowMs = now();
    return { status, total: rows.length, operators: page(rows).map(o => operatorView(o, nowMs)) };
  });

  get('/kyb-queue', admin, async () => {   // the longest wait first
    const rows = (await storesOf().operators.listWhere('status', 'pending')).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const nowMs = now();
    return { pending: rows.length, operators: rows.slice(0, PAGE_MAX).map(o => operatorView(o, nowMs)) };
  });

  get('/operators/:operatorId', admin, async (req) => {
    const operatorId = operatorIdOf(req);
    const stores = storesOf();
    const [o, agents, keys] = await Promise.all([stores.operators.get(operatorId), stores.agents.listWhere('operatorId', operatorId), stores.keys.listWhere('operatorId', operatorId)]);
    if (!o) throw new ApiError('operator_not_found', 404);
    const nowMs = now();
    return { operator: operatorView(o, nowMs), agents: agents.map(agentView), keys: keys.map(k => keyView(k, nowMs)) };
  });

  get('/operators/:operatorId/key-directory', admin, async (req) => {
    const operatorId = operatorIdOf(req);
    const stores = storesOf();
    const [o, keys] = await Promise.all([stores.operators.get(operatorId), stores.keys.listWhere('operatorId', operatorId)]);
    if (!o) throw new ApiError('operator_not_found', 404);
    return { operatorStatus: o.status, ...keyDirectoryView(keys, now()) };
  });

  get('/agents', admin, async (req) => {
    const operatorId = idQ(req.query, 'operatorId', OPERATOR_ID_RE);
    const page = pageQ(req.query);
    const stores = storesOf();
    const agents = (await (operatorId ? stores.agents.listWhere('operatorId', operatorId) : stores.agents.listWhere('status', 'active'))).sort(newestFirst('createdAt', 'agentId'));
    const shown = page(agents);
    // one read per operator on the page, not one per agent
    const keys = (await Promise.all([...new Set(shown.map(a => a.operatorId))].map(o => stores.keys.listWhere('operatorId', o)))).flat();
    const nowMs = now();
    return { total: agents.length, agents: shown.map(a => ({ ...agentView(a), keys: keys.filter(k => k.agentId === a.agentId).map(k => keyView(k, nowMs)) })) };
  });

  get('/mandates', admin, async (req) => {
    const status = enumQ(req.query, 'status', 'active', MANDATE_VIEW_STATUSES);
    const agentId = idQ(req.query, 'agentId', AGENT_ID_RE);
    const page = pageQ(req.query);
    const { mandates } = storesOf();
    const found = await (agentId ? mandates.listWhere('agentId', agentId) : mandates.listWhere('status', status === 'expired' ? 'active' : status));   // `expired` is derived, never stored
    const nowMs = now();
    const rows = found.filter(m => mandateStatus(m, nowMs) === status).sort(newestFirst('createdAt', 'mandateId'));
    return { status, total: rows.length, mandates: page(rows).map(m => mandateView(m, nowMs)) };
  });

  get('/requests', admin, async (req) => {
    const hours = intQ(req.query, 'hours', 24, 1, OVERVIEW_HOURS.at(-1));
    const verdict = enumQ(req.query, 'verdict', null, TRUST_RESULTS);
    const page = pageQ(req.query, 100);
    const w = await storesOf().requests.listSince(new Date(now() - hours * 3600e3).toISOString(), REQUEST_SCAN);
    const rows = w.rows.filter(r => !verdict || r.verdict === verdict).sort(newestFirst('ts', 'requestId'));
    return { hours, verdict, truncated: w.truncated, total: rows.length, requests: page(rows).map(requestView) };
  });

  const sinceIso = (hours) => new Date(now() - hours * 3600e3).toISOString();

  get('/verifications', admin, async (req) => {
    const hours = intQ(req.query, 'hours', 24, 1, OVERVIEW_HOURS.at(-1));
    const result = enumQ(req.query, 'result', null, TRUST_RESULTS);
    const minLevel = intQ(req.query, 'minLevel', 0, 0, 3);
    const cursor = cursorQ(req.query, 'ts', 'verificationId', VERIFICATION_ID_RE);
    const limit = intQ(req.query, 'limit', 50, 1, PAGE_MAX);
    const byTime = newestFirst('ts', 'verificationId');
    const w = await storesOf().verifications.listSince(sinceIso(hours), REQUEST_SCAN);
    const rows = w.rows.filter(v => (!result || v.result === result) && (minLevel === 0 || highestLevel(v) >= minLevel)).sort(byTime);
    const rest = cursor ? rows.filter(v => byTime(cursor, v) < 0) : rows;
    const page = rest.slice(0, limit);
    return { hours, result, minLevel, truncated: w.truncated, total: rows.length, verifications: page.map(verificationView), nextCursor: rest.length > limit ? cursorOf(page.at(-1)) : null };
  });

  get('/verifications/:verificationId', admin, async (req) => {
    const verificationId = pathId(req, 'verificationId', VERIFICATION_ID_RE);
    const { verifications, actions } = storesOf();
    const [v, taken] = await Promise.all([verifications.get(verificationId), actions.listWhere('verificationId', verificationId)]);
    if (!v) throw new ApiError('verification_not_found', 404);
    return { verification: verificationView(v), actions: taken.map(actionView) };
  });

  get('/actions', admin, async (req) => {
    const hours = intQ(req.query, 'hours', 24, 1, OVERVIEW_HOURS.at(-1));
    const policyId = enumQ(req.query, 'policyId', null, Object.values(KYA_POLICY_IDS));
    const page = pageQ(req.query, 100);
    const w = await storesOf().actions.listSince(sinceIso(hours), REQUEST_SCAN);
    const rows = w.rows.filter(a => !policyId || a.policyId === policyId).sort(newestFirst('ts', 'actionId'));
    return { hours, policyId, truncated: w.truncated, total: rows.length, actions: page(rows).map(actionView) };
  });

  // K3 (plan Task 8a), read only
  get('/farms', admin, (req) => {
    const status = enumQ(req.query, 'status', null, CAMPAIGN_STATUSES);
    const limit = intQ(req.query, 'limit', 50, 1, PAGE_MAX);
    return listFarms({ intelligence: intelligenceOf(getRuntime), status, limit });
  });

  get('/farms/:campaignId', admin, (req) => {
    const campaignId = pathId(req, 'campaignId', FARM_ID_RE);
    return readFarm({ intelligence: intelligenceOf(getRuntime), campaignId });
  });

  get('/operators/:operatorId/reputation', admin, (req) => {
    const operatorId = operatorIdOf(req);
    const intelligence = intelligenceOf(getRuntime);
    return readReputation({ services: servicesOf(getRuntime), intelligence, operatorId, nowMs: now() });
  });

  // committed files: readable with KYA off, but 503 migrationRequired without 032 like the other K3 routes. The card module
  // loads the behaviour definitions, so it is imported here (ruling R14); its status is left out: the page reads the policy's mode.
  get('/benchmark', admin, async () => {
    if (getRuntime?.()?.intelligenceStatus?.reason === 'migration_032_missing') throw new ApiError('migration_032_missing', 503);
    let model = { cards: [], unavailable: [{ kind: 'kya_model', reason: 'model card unavailable (model not placed)' }] };
    try {
      const { kyaModelCards } = await import('./model/card.js');
      const found = kyaModelCards();
      const CARD = ['modelId', 'version', 'type', 'featuresVersion', 'trainedAt', 'label', 'limitations', 'policyId'];
      model = { cards: found.cards.map(c => Object.fromEntries(CARD.filter(k => c[k] !== undefined).map(k => [k, c[k]]))), unavailable: found.unavailable };
    } catch (err) { report(err); }
    return { reports: benchmarkReports(), model };
  });

  get('/hijack/evaluation', admin, () => hijackEvaluation());   // K5: the committed reports of the page classifier; needs no running part

  // K4 (plan Task 4), read only
  get('/liability', admin, (req) => {
    const status = enumQ(req.query, 'status', null, LIABILITY_STATUSES);
    const attention = enumQ(req.query, 'attention', null, ['true', 'false']);
    const after = cursorQ(req.query, 'createdAt', 'liabilityId', LIABILITY_ID_RE);
    const limit = intQ(req.query, 'limit', CASES_PER_PAGE, 1, CASES_PER_PAGE);
    return listCases({ ...liabilityOf(getRuntime), status, attention: attention === null ? null : attention === 'true', after, limit });
  });

  get('/liability/summary', admin, () => summarise({ ...liabilityOf(getRuntime), nowMs: now() }));
  get('/liability/evaluation', admin, () => liabilityEvaluation());   // the committed held-out report; needs no running part

  get('/liability/:liabilityId', admin, (req) => {
    const liabilityId = pathId(req, 'liabilityId', LIABILITY_ID_RE);
    return readCase({ ...liabilityOf(getRuntime), liabilityId, nowMs: now() });
  });

  router.use(undecodablePath(fail));
  return router;
}
